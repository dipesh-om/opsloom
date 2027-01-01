import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { BlockedRequestError, type LookupFn } from './ssrf';
import { MAX_RESPONSE_BYTES, MAX_TIMEOUT_MS, performRequest, UpstreamError, type HttpRequest } from './transport';

// Ported from v2 main:packages/core/src/server/integrations/integrations.test.ts ("http:" case) plus Track N Task 8a.
// A local node:http server on 127.0.0.1 stands in for upstreams; a fake resolver maps names to it.

async function withServer(handler: http.RequestListener, fn: (base: string, port: number) => Promise<void>) {
  const server = http.createServer(handler);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`, port);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
}

const get = (url: string, headers: Record<string, string> = {}): HttpRequest => ({ method: 'GET', url, headers, body: null });
const toLoopback: LookupFn = (_h, _o, cb) => cb(null, [{ address: '127.0.0.1', family: 4 }]);

describe('[security] guarded transport', () => {
  test('exports the frozen limits', () => {
    expect(MAX_RESPONSE_BYTES).toBe(1_048_576);
    expect(MAX_TIMEOUT_MS).toBe(30_000);
  });

  test('a loopback URL is refused when private addresses are not allowed', async () => {
    await withServer(
      (_req, res) => res.end('{}'),
      async (base) => {
        await expect(performRequest(get(`${base}/json`), { timeoutMs: 1000, allowPrivate: false })).rejects.toThrow(
          BlockedRequestError,
        );
      },
    );
  });

  test('a refused URL leaves no deadline timer behind', async () => {
    const made: unknown[] = [];
    const cleared: unknown[] = [];
    const st = jest.spyOn(global, 'setTimeout').mockImplementation(((fn: () => void, ms?: number, ...a: unknown[]) => {
      const t = (jest.requireActual('node:timers') as typeof import('node:timers')).setTimeout(fn, ms, ...a);
      if (ms === 12_345) made.push(t);
      return t;
    }) as never);
    const ct = jest.spyOn(global, 'clearTimeout').mockImplementation(((t: NodeJS.Timeout) => {
      cleared.push(t);
      (jest.requireActual('node:timers') as typeof import('node:timers')).clearTimeout(t);
    }) as never);
    try {
      const ac = new AbortController();
      const removed = jest.spyOn(ac.signal, 'removeEventListener');
      await expect(performRequest(get('http://127.0.0.1:9/x'), { timeoutMs: 12_345, allowPrivate: false, signal: ac.signal })).rejects.toThrow(BlockedRequestError);
      expect(removed).toHaveBeenCalledWith('abort', expect.any(Function)); // the caller's signal keeps no listener of ours
      expect(made).toHaveLength(1);
      expect(cleared).toContain(made[0]);
    } finally {
      st.mockRestore();
      ct.mockRestore();
    }
  });

  test('connect-time check: a host resolving to loopback is refused even though the URL passed checkUrl', async () => {
    let hits = 0;
    await withServer(
      (_req, res) => {
        hits++;
        res.end('{}');
      },
      async (_base, port) => {
        // http:// needs allowPrivate for the scheme; use https:// with deny so checkUrl passes and only the lookup refuses.
        await expect(
          performRequest(get(`https://rebind.example:${port}/json`), {
            timeoutMs: 1000,
            allowPrivate: false,
            resolver: toLoopback,
          }),
        ).rejects.toThrow(BlockedRequestError);
        // With allowPrivate the same resolver connects (the checked address is the one connected to).
        const ok = await performRequest(get(`http://dev.example:${port}/json`), {
          timeoutMs: 1000,
          allowPrivate: true,
          resolver: toLoopback,
        });
        expect(ok.status).toBe(200);
        expect(ok.url).toBe(`http://dev.example:${port}/json`);
      },
    );
    expect(hits).toBe(1);
  });

  test('a GET returns status, flattened headers, text and the final URL', async () => {
    await withServer(
      (req, res) => {
        res.setHeader('set-cookie', ['a=1', 'b=2']);
        res.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify({ path: req.url, method: req.method }));
      },
      async (base) => {
        const r = await performRequest(get(`${base}/json?x=1`), { timeoutMs: 1000, allowPrivate: true });
        expect(r.status).toBe(201);
        expect(r.headers['content-type']).toBe('application/json');
        expect(r.headers['set-cookie']).toBe('a=1, b=2');
        expect(JSON.parse(r.text)).toEqual({ path: '/json?x=1', method: 'GET' });
        expect(r.url).toBe(`${base}/json?x=1`);
      },
    );
  });

  test('a POST body is sent with its Content-Length', async () => {
    await withServer(
      (req, res) => {
        let body = '';
        req.on('data', (c: Buffer) => (body += c.toString('utf8')));
        req.on('end', () =>
          res.end(JSON.stringify({ body, len: req.headers['content-length'], type: req.headers['content-type'] })),
        );
      },
      async (base) => {
        const r = await performRequest(
          { method: 'POST', url: `${base}/echo`, headers: { 'Content-Type': 'application/json' }, body: '{"ä":1}' },
          { timeoutMs: 1000, allowPrivate: true },
        );
        expect(JSON.parse(r.text)).toEqual({ body: '{"ä":1}', len: '8', type: 'application/json' });
      },
    );
  });

  test('same-host redirects are followed, other hosts refused, at most 3', async () => {
    await withServer(
      (req, res) => {
        const hop: Record<string, string> = { '/r1': '/r2', '/r2': '/r3', '/r3': '/r4', '/r4': '/json', '/redirect': '/json' };
        if (req.url && hop[req.url]) res.writeHead(302, { location: hop[req.url] }).end();
        else if (req.url === '/away') res.writeHead(302, { location: 'http://127.0.0.2:1/x' }).end();
        else if (req.url === '/scheme') res.writeHead(302, { location: 'https://127.0.0.1:1/x' }).end();
        else if (req.url === '/proto-rel') res.writeHead(302, { location: '//127.0.0.2:1/x' }).end();
        else if (req.url === '/creds') res.writeHead(302, { location: `http://u:p@${req.headers.host}/json` }).end();
        else if (req.url === '/bad') res.writeHead(302, { location: 'http://[' }).end();
        else if (req.url === '/relative') res.writeHead(301, { location: 'json?q=1' }).end();
        else res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ path: req.url, method: req.method }));
      },
      async (base) => {
        const opts = { timeoutMs: 1000, allowPrivate: true };
        const ok = await performRequest(get(`${base}/redirect`), opts);
        expect(ok.status).toBe(200);
        expect(JSON.parse(ok.text)).toEqual({ path: '/json', method: 'GET' });
        expect(ok.url).toBe(`${base}/json`);
        // /r2 → /r3 → /r4 → /json: 3 redirects are allowed.
        expect((await performRequest(get(`${base}/r2`), opts)).status).toBe(200);
        // /r1 → … → /json: 4 redirects.
        await expect(performRequest(get(`${base}/r1`), opts)).rejects.toThrow('Too many redirects');
        await expect(performRequest(get(`${base}/r1`), opts)).rejects.toThrow(UpstreamError);
        await expect(performRequest(get(`${base}/redirect`), { ...opts, maxRedirects: 0 })).rejects.toThrow(
          'Too many redirects',
        );
        await expect(performRequest(get(`${base}/away`), opts)).rejects.toThrow(/another host/);
        await expect(performRequest(get(`${base}/away`), opts)).rejects.toThrow(BlockedRequestError);
        await expect(performRequest(get(`${base}/scheme`), opts)).rejects.toThrow(/another host/);
        await expect(performRequest(get(`${base}/proto-rel`), opts)).rejects.toThrow(/another host/);
        await expect(performRequest(get(`${base}/creds`), opts)).rejects.toThrow(/credentials/);
        await expect(performRequest(get(`${base}/bad`), opts)).rejects.toThrow(UpstreamError);
        await expect(performRequest(get(`${base}/bad`), opts)).rejects.toThrow('Invalid redirect location');
        expect((await performRequest(get(`${base}/relative`), opts)).url).toBe(`${base}/json?q=1`);
      },
    );
  });

  test('a 303 (and a 301/302 after POST) turns into a GET without a body', async () => {
    await withServer(
      (req, res) => {
        if (req.url === '/see-other') res.writeHead(303, { location: '/json' }).end();
        else if (req.url === '/moved') res.writeHead(302, { location: '/json' }).end();
        else if (req.url === '/keep') res.writeHead(307, { location: '/json' }).end();
        else {
          let body = '';
          req.on('data', (c: Buffer) => (body += c.toString('utf8')));
          req.on('end', () => res.end(JSON.stringify({ method: req.method, body, type: req.headers['content-type'] ?? null })));
        }
      },
      async (base) => {
        const post = (path: string): HttpRequest => ({
          method: 'POST',
          url: base + path,
          headers: { 'Content-Type': 'text/plain' },
          body: 'hi',
        });
        const opts = { timeoutMs: 1000, allowPrivate: true };
        expect(JSON.parse((await performRequest(post('/see-other'), opts)).text)).toEqual({ method: 'GET', body: '', type: null });
        expect(JSON.parse((await performRequest(post('/moved'), opts)).text)).toEqual({ method: 'GET', body: '', type: null });
        expect(JSON.parse((await performRequest(post('/keep'), opts)).text)).toEqual({
          method: 'POST',
          body: 'hi',
          type: 'text/plain',
        });
      },
    );
  });

  test('a redirect to the metadata IP is refused even with allowPrivate', async () => {
    await withServer(
      (req, res) => {
        if (req.url === '/md') res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data' }).end();
        else res.writeHead(302, { location: 'http://metadata.google.internal/computeMetadata/v1/' }).end();
      },
      async (base) => {
        const opts = { timeoutMs: 1000, allowPrivate: true };
        await expect(performRequest(get(`${base}/md`), opts)).rejects.toThrow(BlockedRequestError);
        await expect(performRequest(get(`${base}/md`), opts)).rejects.toThrow(/metadata/);
        await expect(performRequest(get(`${base}/gce`), opts)).rejects.toThrow(BlockedRequestError);
      },
    );
  });

  test('response cap: 1 MB by default, maxBytes overrides (Inflow 5 MB)', async () => {
    const big = 'x'.repeat(MAX_RESPONSE_BYTES + 1);
    await withServer(
      (req, res) => {
        if (req.url === '/exact') res.end('x'.repeat(MAX_RESPONSE_BYTES));
        else if (req.url === '/small') res.end('x'.repeat(2048));
        else res.end(big);
      },
      async (base) => {
        const opts = { timeoutMs: 5000, allowPrivate: true };
        await expect(performRequest(get(`${base}/big`), opts)).rejects.toThrow(UpstreamError);
        await expect(performRequest(get(`${base}/big`), opts)).rejects.toThrow(/larger than 1024 KB/);
        expect((await performRequest(get(`${base}/exact`), opts)).text).toHaveLength(MAX_RESPONSE_BYTES);
        const inflow = await performRequest(get(`${base}/big`), { ...opts, maxBytes: 5 * 1024 * 1024 });
        expect(inflow.status).toBe(200);
        expect(inflow.text).toHaveLength(MAX_RESPONSE_BYTES + 1);
        await expect(performRequest(get(`${base}/small`), { ...opts, maxBytes: 1024 })).rejects.toThrow(UpstreamError);
      },
    );
  });

  test('an AbortSignal aborts the exchange (Task 9: a job perform deadline); already aborted never connects', async () => {
    const timers: NodeJS.Timeout[] = [];
    const seen: string[] = [];
    await withServer(
      (req, res) => {
        seen.push(req.url ?? '');
        timers.push(setTimeout(() => res.end('late'), 1500));
      },
      async (base) => {
        const abort = new AbortController();
        const started = Date.now();
        const pending = performRequest(get(`${base}/slow`), { timeoutMs: 5000, allowPrivate: true, signal: abort.signal });
        setTimeout(() => abort.abort(), 50);
        await expect(pending).rejects.toThrow(/Aborted/);
        expect(Date.now() - started).toBeLessThan(1000);
        await expect(performRequest(get(`${base}/never`), { timeoutMs: 5000, allowPrivate: true, signal: AbortSignal.abort() })).rejects.toThrow(/Aborted/);
        await new Promise((r) => setTimeout(r, 100)); // give a stray connection time to show up
        // count only /never: an earlier request (e.g. the aborted /slow one) can reach the server late on a loaded box
        expect(seen.filter((u) => u === '/never')).toHaveLength(0);
      },
    );
    timers.forEach(clearTimeout);
  });

  test('timeout is clamped to 100 ms – 30 s and reported', async () => {
    const timers: NodeJS.Timeout[] = [];
    await withServer(
      (req, res) => {
        if (req.url === '/slow-body') res.writeHead(200).write('partial'); // headers arrive, the body stalls
        timers.push(setTimeout(() => res.end('late'), 1500));
      },
      async (base) => {
        const started = Date.now();
        await expect(performRequest(get(`${base}/slow`), { timeoutMs: 10, allowPrivate: true })).rejects.toThrow(
          /Timed out after 100 ms/,
        );
        expect(Date.now() - started).toBeGreaterThanOrEqual(90);
        await expect(performRequest(get(`${base}/slow`), { timeoutMs: 200, allowPrivate: true })).rejects.toThrow(
          UpstreamError,
        );
        // The timeout covers the body too, not just the headers.
        await expect(performRequest(get(`${base}/slow-body`), { timeoutMs: 200, allowPrivate: true })).rejects.toThrow(
          /Timed out after 200 ms/,
        );
      },
    );
    timers.forEach(clearTimeout);
    // Upper clamp: an over-long timeout is reported as 30 s (checked without waiting through a DNS failure).
    const hang: LookupFn = () => undefined;
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      const slow = performRequest(get('https://hang.example/'), { timeoutMs: 999_999, allowPrivate: false, resolver: hang });
      jest.advanceTimersByTime(MAX_TIMEOUT_MS - 1);
      const assertion = expect(slow).rejects.toThrow(/Timed out after 30000 ms/);
      jest.advanceTimersByTime(1);
      await assertion;
    } finally {
      jest.useRealTimers();
    }
  });

  test('Accept-Encoding is identity and the user agent names the platform', async () => {
    await withServer(
      (req, res) => res.end(JSON.stringify({ enc: req.headers['accept-encoding'], ua: req.headers['user-agent'] })),
      async (base) => {
        const r = await performRequest(get(`${base}/h`), { timeoutMs: 1000, allowPrivate: true });
        expect(JSON.parse(r.text)).toEqual({ enc: 'identity', ua: 'workflow-builder-platform/3' });
        // A configured header can't switch compression on (the size cap counts the bytes as received).
        for (const name of ['Accept-Encoding', 'accept-encoding']) {
          const o = await performRequest(get(`${base}/h`, { [name]: 'gzip' }), { timeoutMs: 1000, allowPrivate: true });
          expect(JSON.parse(o.text).enc).toBe('identity');
        }
        const ua = await performRequest(get(`${base}/h`, { 'User-Agent': 'custom/1' }), { timeoutMs: 1000, allowPrivate: true });
        expect(JSON.parse(ua.text).ua).toBe('custom/1');
      },
    );
  });
});

describe('[integrations] guarded transport: binary bodies', () => {
  test('every byte value reaches the upstream unchanged, with the byte length as Content-Length', async () => {
    const bytes = Buffer.from(Array.from({ length: 256 }, (_v, i) => i));
    let got: Buffer = Buffer.alloc(0);
    let length = '';
    await withServer(
      (req, res) => {
        const chunks: Buffer[] = [];
        length = String(req.headers['content-length']);
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          got = Buffer.concat(chunks);
          res.end('ok');
        });
      },
      async (base) => {
        const r = await performRequest({ method: 'POST', url: `${base}/x`, headers: { 'Content-Type': 'application/octet-stream' }, body: bytes }, { timeoutMs: 2000, allowPrivate: true });
        expect(r.status).toBe(200);
      },
    );
    expect(got.equals(bytes)).toBe(true);
    expect(length).toBe('256');
  });
});
