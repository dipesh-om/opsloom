// An in-process HTTP fake of the platform routes the kit calls. Records every request; bodies only as parsed JSON.
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface FakeRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
}
export interface FakePlatform {
  url: string;
  requests: FakeRequest[];
  /** Answers by `METHOD path` (query dropped); a function sees the parsed body and request. A key ending in `*` matches by prefix. Unknown routes answer 404. */
  routes: Map<string, (req: FakeRequest) => { status?: number; body?: unknown; headers?: Record<string, string | string[]> }>;
  close(): Promise<void>;
}

export async function startFakePlatform(): Promise<FakePlatform> {
  const requests: FakeRequest[] = [];
  const routes: FakePlatform['routes'] = new Map();
  const server = createServer((incoming: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    incoming.on('data', (c: Buffer) => chunks.push(c));
    incoming.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: unknown = undefined;
      try {
        body = raw ? JSON.parse(raw) : undefined;
      } catch {
        body = raw;
      }
      const req: FakeRequest = { method: incoming.method ?? '', url: incoming.url ?? '', headers: incoming.headers, body };
      requests.push(req);
      const path = req.url.split('?')[0]!;
      // a key ending in `*` matches any path with that prefix
      const handler = routes.get(`${req.method} ${path}`) ?? [...routes].find(([k]) => k.endsWith('*') && `${req.method} ${path}`.startsWith(k.slice(0, -1)))?.[1];
      const out = handler ? handler(req) : { status: 404, body: { code: 'not_found', message: 'no route' } };
      res.writeHead(out.status ?? 200, { 'content-type': 'application/json', ...(out.headers ?? {}) });
      res.end(out.status === 204 ? undefined : JSON.stringify(out.body ?? {}));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    routes,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
