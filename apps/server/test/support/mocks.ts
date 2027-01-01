import { type ChildProcess, spawn } from 'node:child_process';
import { resolve } from 'node:path';

// 02-interfaces.md §10/§11.4: the mock API server for integration tests. Spawns `node scripts/mocks/server.mjs` on a
// free port (MOCKS_PORT=0, ENABLE_MOCK_APIS=true), reads its `MOCKS_URL=` line and drives the control endpoints.

const SERVER = resolve(__dirname, '..', '..', '..', '..', 'scripts', 'mocks', 'server.mjs');
const START_TIMEOUT_MS = 10_000;

export interface MockFault {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  /** Required unless `drop`. */
  status?: number;
  times: number;
  delayMs?: number;
  body?: unknown;
  /** (Task 13d) apply the route (e.g. record the effect), then destroy the socket without an answer. */
  drop?: boolean;
}

/** `GET /__mock/effects` (Task 13d): calls that reached the effect handler, and distinct effects (by Idempotency-Key). */
export interface MockEffects {
  calls: number;
  distinct: number;
}

export interface Mocks {
  url: string;
  /** Recorded `{method, path, query, headers, body, at}` calls, oldest first; `path` filters by exact path. */
  requests(path?: string): Promise<unknown[]>;
  /** The next `times` calls matching `method path` answer `status` (with `body`, after `delayMs`). */
  fault(f: MockFault): Promise<void>;
  /** (Task 13d) the counters of `POST /__mock/effects`. */
  effects(): Promise<MockEffects>;
  /** Clears the request log, every pending fault and the recorded effects. */
  reset(): Promise<void>;
  close(): Promise<void>;
}

async function control(url: string, method: string, path: string, body?: unknown): Promise<Response> {
  const res = await fetch(`${url}${path}`, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`mock control ${method} ${path} failed: ${res.status} ${await res.text()}`);
  return res;
}

function waitForUrl(child: ChildProcess): Promise<string> {
  return new Promise((resolveUrl, reject) => {
    let out = '';
    let err = '';
    const timer = setTimeout(() => fail(new Error(`mock server did not start within ${START_TIMEOUT_MS} ms\n${err}`)), START_TIMEOUT_MS);
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout?.off('data', onOut);
      child.stderr?.off('data', onErr);
      child.off('exit', onExit);
      child.off('error', fail);
    };
    function fail(e: Error) {
      cleanup();
      child.kill('SIGKILL');
      reject(e);
    }
    function onOut(chunk: Buffer) {
      out += chunk.toString('utf8');
      const m = /^MOCKS_URL=(\S+)$/m.exec(out);
      if (m) {
        cleanup();
        child.stdout?.resume();
        resolveUrl(m[1]);
      }
    }
    function onErr(chunk: Buffer) {
      err += chunk.toString('utf8');
    }
    function onExit(code: number | null) {
      fail(new Error(`mock server exited (${code}) before printing MOCKS_URL\n${err}`));
    }
    child.stdout?.on('data', onOut);
    child.stderr?.on('data', onErr);
    child.once('exit', onExit);
    child.once('error', fail);
  });
}

export async function startMocks(): Promise<Mocks> {
  const child = spawn(process.execPath, [SERVER], {
    env: { ...process.env, MOCKS_PORT: '0', ENABLE_MOCK_APIS: 'true' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const url = await waitForUrl(child);
  // Keep draining stderr so a chatty child never blocks on a full pipe.
  child.stderr?.resume();
  let closed: Promise<void> | null = null;

  return {
    url,
    async requests(path) {
      const q = path === undefined ? '' : `?path=${encodeURIComponent(path)}`;
      return (await (await control(url, 'GET', `/__mock/requests${q}`)).json()) as unknown[];
    },
    async fault(f) {
      await control(url, 'POST', '/__mock/faults', f);
    },
    async effects() {
      return (await (await control(url, 'GET', '/__mock/effects')).json()) as MockEffects;
    },
    async reset() {
      await control(url, 'DELETE', '/__mock/razorpay/links');
      await control(url, 'DELETE', '/__mock/cashfree/state');
      await control(url, 'DELETE', '/__mock/requests');
      await control(url, 'DELETE', '/__mock/faults');
      await control(url, 'DELETE', '/__mock/effects');
    },
    close() {
      closed ??= new Promise<void>((done) => {
        if (child.exitCode !== null || child.signalCode !== null) return done();
        child.once('exit', () => done());
        child.kill('SIGTERM');
      });
      return closed;
    },
  };
}
