import * as bcrypt from 'bcryptjs';
import { PlatformError } from '../../../common/errors';
import { WEBHOOK_MAX_RECORDS, bcryptOps, parseRecords, receiptKey, signBody, verifySecretHeader, verifySignature } from './webhook-auth';
import { MAX_TRACKED_KEYS as MAX_TRACKED_IPS } from '../../../common/http/mem-buckets';
import { InflowWebhookIpLimiter, ipKey } from './ip-limiter';
import { InflowWebhookGate } from './gate';
import { wrapRequestSerializer } from 'pino-std-serializers';
import { redactWebhookQuery, reqSerializer } from '../../../common/http/req-serializer';
import { DEFAULT_INFLOW_LIMITS } from '../runtime/http';

const body = Buffer.from(JSON.stringify([{ id: 'a' }]));

describe('[inflow] webhook auth helpers', () => {
  test('verifySignature: correct MAC passes; wrong MAC, wrong body, malformed header, missing secret all fail', () => {
    const good = `sha256=${signBody(body, 's3cret')}`;
    expect(verifySignature(body, good, 's3cret')).toBe(true);
    expect(verifySignature(body, `SHA256=${signBody(body, 's3cret')}`, 's3cret')).toBe(false); // the scheme is lower-case
    expect(verifySignature(body, `sha256=${signBody(body, 'other')}`, 's3cret')).toBe(false);
    expect(verifySignature(Buffer.from('[]'), good, 's3cret')).toBe(false);
    for (const h of ['', 'sha256=', 'sha256=zz', `sha256=${'0'.repeat(63)}`, good.slice(7), `${good}00`]) expect(verifySignature(body, h, 's3cret')).toBe(false);
    expect(verifySignature(body, good, null)).toBe(false);
  });

  test('verifySecretHeader: bcrypt match only; no hash never matches', async () => {
    const hash = bcrypt.hashSync('right-secret', 4);
    expect(await verifySecretHeader('right-secret', hash)).toBe(true);
    expect(await verifySecretHeader('wrong', hash)).toBe(false);
    expect(await verifySecretHeader('right-secret', null)).toBe(false);
    expect(await verifySecretHeader('x', 'not-a-bcrypt-hash')).toBe(false);
  });

  test('a sync without a hash does no bcrypt work at all', async () => {
    const spy = jest.spyOn(bcryptOps, 'compare');
    try {
      expect(await verifySecretHeader('anything', null)).toBe(false);
      expect(spy).not.toHaveBeenCalled();
      await verifySecretHeader('anything', bcrypt.hashSync('x', 4));
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  test('receiptKey: header keys and body hashes live in different namespaces; bad headers are 400', () => {
    expect(receiptKey('abc', 'h1')).toBe('k:abc');
    expect(receiptKey(undefined, 'h1')).toBe('h:h1');
    expect(receiptKey('h:h1', 'h1')).not.toBe(receiptKey(undefined, 'h1'));
    for (const bad of ['', 'x'.repeat(256), 'a\nb', 'é']) expect(() => receiptKey(bad, 'h')).toThrow(PlatformError);
  });

  test('parseRecords: object or array of objects; anything else is type_mismatch (boundary inflow.webhook); over the cap is 413', () => {
    expect(parseRecords(Buffer.from('{"a":1}'))).toEqual([{ a: 1 }]);
    expect(parseRecords(Buffer.from('[{"a":1},{"b":2}]'))).toEqual([{ a: 1 }, { b: 2 }]);
    expect(parseRecords(Buffer.from('[]'))).toEqual([]);
    for (const bad of ['"x"', '1', 'null', '[1]', '[{"a":1},[]]', 'nope', '']) {
      try {
        parseRecords(Buffer.from(bad));
        throw new Error(`accepted ${bad}`);
      } catch (e) {
        expect([(e as PlatformError).code, (e as PlatformError).details]).toEqual(['type_mismatch', expect.objectContaining({ boundary: 'inflow.webhook' })]);
      }
    }
    const many = Buffer.from(JSON.stringify(Array.from({ length: WEBHOOK_MAX_RECORDS + 1 }, () => ({}))));
    expect(() => parseRecords(many)).toThrow(expect.objectContaining({ code: 'payload_too_large' }));
  });
});

describe('[inflow] webhook ip limiter', () => {
  const make = (perMinute: number) => {
    const l = new InflowWebhookIpLimiter({ ...DEFAULT_INFLOW_LIMITS, webhookIpPerMinute: perMinute });
    let t = 1_000_000;
    l.now = () => t;
    return { l, advance: (ms: number) => (t += ms) };
  };

  test('a per-IP bucket of N/min: the N+1th is refused with a wait, other IPs are unaffected, time refills', () => {
    const { l, advance } = make(3);
    expect([l.take('a'), l.take('a'), l.take('a')]).toEqual([null, null, null]);
    expect(l.take('a')).toBeGreaterThanOrEqual(1);
    expect(l.take('b')).toBeNull();
    advance(21_000); // 3/min = one token per 20 s
    expect(l.take('a')).toBeNull();
  });

  test('the global bucket (20x) limits many IPs together', () => {
    const { l } = make(1); // global capacity 20
    const got = Array.from({ length: 25 }, (_, i) => l.take(`ip${i}`));
    expect(got.filter((x) => x === null)).toHaveLength(20);
    expect(got[24]).toBeGreaterThanOrEqual(1);
  });

  test('ipKey: IPv4-mapped IPv6 is the IPv4 address; other IPv6 is keyed by /64; IPv4 is itself', () => {
    for (const mapped of ['::ffff:10.1.2.3', '0:0:0:0:0:ffff:10.1.2.3', '::ffff:0a01:0203', '::FFFF:10.1.2.3%eth0', '0000:0000:0000:0000:0000:ffff:0a01:0203']) expect(ipKey(mapped)).toBe('10.1.2.3');
    expect(ipKey('::ffff:1:2')).toBe('0.1.0.2');
    expect(ipKey('fe80::1%eth0')).toBe(ipKey('fe80::2')); // zone ids are dropped, same /64
    expect(ipKey('10.1.2.3')).toBe('10.1.2.3');
    expect(ipKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd')).toBe(ipKey('2001:0db8:0001:0002::1'));
    expect(ipKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd')).not.toBe(ipKey('2001:db8:1:3:aaaa:bbbb:cccc:dddd'));
    expect(ipKey('2001:DB8::1')).toBe(ipKey('2001:db8:0:0:5::9'));
    expect(ipKey('::1')).toBe('0:0:0:0::/64');
  });

  test('addresses of one /64 share a bucket; the IPv4-mapped form shares with the plain IPv4 address', () => {
    const { l } = make(2);
    expect([l.take('2001:db8::1'), l.take('2001:db8::2'), l.take('2001:db8::ffff')].map((x) => x === null)).toEqual([true, true, false]);
    const m = make(1);
    expect(m.l.take('10.0.0.9')).toBeNull();
    expect(m.l.take('::ffff:10.0.0.9')).toBeGreaterThanOrEqual(1);
  });

  test('the default per-IP rate is 600/min', () => {
    const l = new InflowWebhookIpLimiter({ ...DEFAULT_INFLOW_LIMITS });
    l.now = () => 0;
    expect(Array.from({ length: 700 }, () => l.take('1.1.1.1')).filter((x) => x === null)).toHaveLength(600);
  });

  test('the per-IP map is bounded', () => {
    const { l } = make(1_000_000);
    for (let i = 0; i < MAX_TRACKED_IPS + 50; i++) l.take(`10.${i}`);
    expect(l.size).toBeLessThanOrEqual(MAX_TRACKED_IPS);
  });
});

describe('[inflow] webhook log redaction', () => {
  test('the query string of a webhook URL never reaches the request serializer output', () => {
    const id = '0190a000-0000-7000-8000-000000000001';
    const out = reqSerializer({ url: `/v1/inflow/webhooks/${id}?secret=hunter2&x-wb-secret=hunter2#frag` });
    expect(JSON.stringify(out)).not.toContain('hunter2');
    expect(out.url).toBe(`/v1/inflow/webhooks/${id}`);
    // through pino-http's real wrapping: the standard serializer copies `query` and `params` first
    const ser = wrapRequestSerializer(reqSerializer as never);
    for (const url of [`/v1/inflow/webhooks/${id}?secret=hunter2`, `http://api.example.com/v1/inflow/webhooks/${id}?secret=hunter2`]) {
      const req = { id: 'r1', method: 'POST', url, originalUrl: url, query: { secret: 'hunter2' }, params: { syncId: id }, headers: { host: 'x' }, socket: { remoteAddress: '::1', remotePort: 1 } };
      const logged = ser(req as never) as { url: string; query?: unknown };
      expect(JSON.stringify(logged)).not.toContain('hunter2');
      expect(logged.url).not.toContain('?');
    }
    // the payment webhook route is redacted the same way
    expect(reqSerializer({ url: `/v1/integrations/webhooks/${id}?secret=hunter2`, query: { secret: 'hunter2' } })).toEqual({ url: `/v1/integrations/webhooks/${id}`, query: {} });
    expect(redactWebhookQuery('/V1/Inflow/Webhooks/x?secret=1')).toBe('/V1/Inflow/Webhooks/x');
    expect(redactWebhookQuery('/v1/tables?limit=5')).toBe('/v1/tables?limit=5'); // other routes keep theirs
    expect(reqSerializer({ url: '/v1/invitations/abc123?x=1', params: { token: 'abc123' } })).toEqual({ url: '/v1/invitations/[redacted]?x=1', params: {} });
  });
});

describe('[inflow] webhook concurrency gate (unit)', () => {
  const env = { DB_POOL_MAX: 40 };
  test('per-workspace and global limits, no waiting, release is idempotent and frees the slot', () => {
    const g = new InflowWebhookGate({ ...DEFAULT_INFLOW_LIMITS, webhookWorkspaceConcurrency: 2, webhookGlobalConcurrency: 3 }, env);
    const a1 = g.tryAcquire('a')!;
    const a2 = g.tryAcquire('a')!;
    expect(g.tryAcquire('a')).toBeNull(); // per workspace
    const b1 = g.tryAcquire('b')!;
    expect(g.tryAcquire('c')).toBeNull(); // global 3
    a1();
    a1(); // a second release does nothing
    expect(g.active).toBe(2);
    expect(g.tryAcquire('c')).not.toBeNull();
    a2();
    b1();
  });
  test('defaults: 4 per workspace, max(2, pool/4) per process', () => {
    const g = new InflowWebhookGate({ ...DEFAULT_INFLOW_LIMITS }, { DB_POOL_MAX: 4 });
    expect([g.tryAcquire('a'), g.tryAcquire('b'), g.tryAcquire('c')].map((x) => x !== null)).toEqual([true, true, false]);
    const h = new InflowWebhookGate({ ...DEFAULT_INFLOW_LIMITS }, env);
    const got = Array.from({ length: 12 }, (_, i) => h.tryAcquire(`w${Math.floor(i / 4)}`)).filter((x) => x !== null);
    expect(got).toHaveLength(10); // 40 / 4
  });
});
