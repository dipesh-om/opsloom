import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface Recorded {
  method: string;
  url: string;
  authorization: string | undefined;
  body?: string;
}

export interface TestServer {
  url: string;
  requests: Recorded[];
  /** What the export answers (replaced between calls to simulate server changes). */
  export: { files: Record<string, string>; omitted?: { kind: string; key: string; reason: string }[]; raw?: unknown };
  /** When set, every request is answered with this status and a JSON message (a failing server). */
  fail: { status: number; message: string; code?: string; details?: { reason: string }; /** When set, the answer body is exactly this text (not JSON), whatever the message says. */ raw?: string } | null;
  /** When set, every request is answered with a 302 to this location. */
  redirect: string | null;
  /** Answers of `GET /job`, in order; the last one repeats. */
  jobs: unknown[];
  /** The sample results `POST /v1/workspaces/:ws/config/samples/run` answers, by workflow key (a key not here is `found: false`). */
  sampleRuns: Record<string, unknown[]>;
  /** Workflows the server did not run (`cap`, `deadline`, `rate_limited`), by key: answered `found: true, results: [], skipped`. */
  sampleSkips: Record<string, string>;
  /** Workflows whose run failed on the server, by key: answered `found: true, results: [], skipped: 'error', error: { code }`. */
  sampleErrors: Record<string, string>;
  /** The named secrets this fake holds (name to value); the list answers names only. `secretsRaw` replaces the list answer. */
  secrets: Record<string, string>;
  secretsRaw?: unknown;
  /** What `GET config/plans/:id` answers (a PlanDTO), the answer of `POST config/deployments` and that of `POST config/push`. */
  plan: unknown;
  deployment: unknown;
  push: unknown;
  /** What `GET config/status` answers (a StatusDTO). */
  status: unknown;
  /** What `GET config/verify/:id` answers, in order (the last repeats). */
  verifies: unknown[];
  /** What `POST config/verify` answers. */
  verifyAccepted: unknown;
  /** What `GET config/deployments/:id` answers (a DeploymentDTO) and what `POST config/deployments/:id/watch` answers, in order (the last repeats). */
  deploymentGet: unknown;
  watches: unknown[];
  /** What `POST config/diff` answers. */
  diff: unknown;
  close(): Promise<void>;
}

/** An in-process fake of the config API: serves `GET /v1/workspaces/:ws/config/export` for the bearer key it was given. */
export async function startTestServer(key: string, workspace = 'demo-ws'): Promise<TestServer> {
  const state: Omit<TestServer, 'url' | 'close'> = { requests: [], export: { files: {} }, fail: null, redirect: null, jobs: [], sampleRuns: {}, sampleSkips: {}, sampleErrors: {}, secrets: {}, plan: null, deployment: null, push: null, diff: { changes: [] }, verifies: [], verifyAccepted: { deploymentId: '00000000-0000-4000-8000-0000000000d1' }, deploymentGet: null, watches: [], status: null };
  const server = createServer((req: IncomingMessage, res) => {
    const rec: Recorded = { method: req.method ?? '', url: req.url ?? '', authorization: req.headers.authorization };
    state.requests.push(rec);
    // every answer closes its connection: a pooled socket that this server's keep-alive timer closes while a slow runner is about to reuse it makes fetch fail with ECONNRESET
    const send = (status: number, body: unknown): void => {
      res.writeHead(status, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify(body));
    };
    if (state.redirect) {
      res.writeHead(302, { location: state.redirect, connection: 'close' });
      return void res.end();
    }
    if (state.fail?.raw !== undefined) {
      res.writeHead(state.fail.status, { 'content-type': 'text/plain', connection: 'close' });
      return void res.end(state.fail.raw);
    }
    if (state.fail) return send(state.fail.status, { ...(state.fail.code ? { code: state.fail.code } : {}), message: state.fail.message, ...(state.fail.details ? { details: state.fail.details } : {}) });
    if (req.headers.authorization !== `Bearer ${key}`) return send(401, { message: 'Invalid API key' });
    if (req.method === 'GET' && req.url === '/job') {
      const n = state.requests.filter((r) => r.url === '/job').length;
      return send(200, state.jobs[Math.min(n, state.jobs.length) - 1]);
    }
    if (req.method === 'GET' && req.url === `/v1/workspaces/${workspace}/config/export`) {
      return send(200, state.export.raw ?? { files: state.export.files, formatVersion: 1, omitted: state.export.omitted ?? [] });
    }
    if (req.method === 'POST' && req.url === `/v1/workspaces/${workspace}/config/samples/run`) {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        rec.body = Buffer.concat(chunks).toString('utf8');
        const asked = (JSON.parse(rec.body) as { workflows?: string[] }).workflows ?? Object.keys(state.sampleRuns);
        send(200, { workflows: asked.map((key) => (key in state.sampleErrors ? { key, found: true, results: [], skipped: 'error', error: { code: state.sampleErrors[key] } } : key in state.sampleSkips ? { key, found: true, results: [], skipped: state.sampleSkips[key] } : { key, found: key in state.sampleRuns, results: state.sampleRuns[key] ?? [] })) });
      });
      return;
    }
    const cfg = `/v1/workspaces/${workspace}/config`;
    const reply = (status: number, answer: () => unknown): void => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        rec.body = Buffer.concat(chunks).toString('utf8');
        send(status, answer());
      });
    };
    if (req.method === 'GET' && req.url === `${cfg}/status`) return send(200, state.status);
    if (req.method === 'POST' && req.url === `${cfg}/diff`) return reply(200, () => state.diff);
    if (req.method === 'POST' && req.url === `${cfg}/plans`) return reply(202, () => ({ planId: '00000000-0000-4000-8000-000000000001' }));
    if (req.method === 'GET' && req.url?.startsWith(`${cfg}/plans/`)) return send(200, state.plan);
    if (req.method === 'POST' && req.url === `${cfg}/verify`) return reply(202, () => state.verifyAccepted);
    if (req.method === 'GET' && req.url?.startsWith(`${cfg}/verify/`)) {
      const n = state.requests.filter((r) => r.method === 'GET' && r.url?.startsWith(`${cfg}/verify/`)).length;
      return send(200, state.verifies[Math.min(n, state.verifies.length) - 1]);
    }
    if (req.method === 'POST' && req.url === `${cfg}/deployments`) return reply(201, () => state.deployment);
    if (req.method === 'GET' && req.url?.startsWith(`${cfg}/deployments/`)) return send(200, state.deploymentGet);
    if (req.method === 'POST' && req.url?.startsWith(`${cfg}/deployments/`) && req.url.endsWith('/watch')) {
      return reply(200, () => state.watches[Math.min(state.requests.filter((r) => r.url?.endsWith('/watch')).length, state.watches.length) - 1]);
    }
    if (req.method === 'POST' && req.url === `${cfg}/push`) return reply(200, () => state.push);
    const sec = `/v1/workspaces/${workspace}/config/secrets`;
    if (req.method === 'GET' && req.url === sec) {
      return send(200, state.secretsRaw ?? Object.keys(state.secrets).sort().map((name) => ({ name, set: true, updatedBy: null, updatedAt: null })));
    }
    if (req.method === 'PUT' && req.url?.startsWith(`${sec}/`)) {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const name = req.url!.slice(sec.length + 1);
        state.secrets[name] = (JSON.parse(Buffer.concat(chunks).toString('utf8')) as { value: string }).value;
        send(200, { name, set: true, updatedBy: null, updatedAt: null });
      });
      return;
    }
    send(404, { message: 'not found' });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return Object.assign(state, {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))),
  });
}
