// Mock API server for local runs and tests (02-interfaces §11.4, spec §2.14.4). `node:http` only, no dependencies.
//
//   node scripts/mocks/server.mjs        (npm run mocks) serves on MOCKS_PORT (default 3004) until killed and prints
//                                        MOCKS_URL=http://127.0.0.1:<port>; answers only with ENABLE_MOCK_APIS=true.
//
// Route modules: scripts/mocks/routes/<name>.mjs `export default MockRoute[]`, loaded in filename order (`*.test.mjs`
// files are skipped); a duplicate `METHOD path` fails startup.
//   MockRoute    {method: 'GET'|'POST'|'PUT'|'PATCH'|'DELETE'; path: string /* exact, or with :param segments */;
//                 handle(req: MockRequest): MockResponse | Promise<MockResponse>}
//   MockRequest  {method; path; params: Record<string,string>; query: URLSearchParams; headers: Record<string,string>;
//                 body: unknown /* parsed JSON or null */; rawBody: string;
//                 recorded(): a copy of the request log, oldest first (a route with `record: false` is not logged itself)}
//   MockResponse {status?: number; headers?: Record<string,string>; json?: unknown; text?: string; delayMs?: number;
//                 chunks?: (string|Buffer)[] /* sent as Transfer-Encoding: chunked, no Content-Length */}
//
// Control endpoints (never recorded, never faulted):
//   GET /health                          → {ok: true}
//   GET /__mock/requests?path=           → recorded [{method, path, query, headers, body, at}] (oldest first)
//   DELETE /__mock/requests              → clears the log
//   POST /__mock/faults {method, path, status, times, delayMs?, body?, drop?}
//                                        → the next `times` matching calls answer `status` (with `body`, after `delayMs`)
//   DELETE /__mock/faults                → clears pending faults
//   POST /__mock/effects                 (Track N Task 13d) an upstream "side effect" with idempotency: records one
//                                        effect per distinct Idempotency-Key (no key → always a new effect); a repeat
//                                        returns the stored effect with replayed: true → {effect: {id, key, body, at},
//                                        replayed}. Unlike the other control routes it is recorded and can be faulted;
//                                        a fault with `drop: true` applies the effect, then destroys the socket
//                                        without an answer (an "unknown outcome" for the caller).
//   GET /__mock/effects                  → {calls, distinct} (calls that reached the effect handler, distinct effects)
//   DELETE /__mock/effects               → resets the effects
import { createServer } from 'node:http';
import { readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROUTES_DIR = join(HERE, 'routes');
const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
const MAX_BODY_BYTES = 10 * 1024 * 1024;
const MAX_RECORDED = 10_000;

/** Loads every route module of `dir` in filename order and checks for duplicate `METHOD path` pairs. */
export async function loadRoutes(dir = DEFAULT_ROUTES_DIR) {
  let names;
  try {
    names = await readdir(dir);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  const files = names.filter((n) => n.endsWith('.mjs') && !n.endsWith('.test.mjs')).sort();
  const routes = [];
  const seen = new Map();
  for (const file of files) {
    const mod = await import(pathToFileURL(join(dir, file)).href);
    const list = mod.default;
    if (!Array.isArray(list)) throw new Error(`mock route module ${file} must export default MockRoute[]`);
    for (const route of list) {
      if (!route || !METHODS.has(route.method) || typeof route.path !== 'string' || !route.path.startsWith('/') || typeof route.handle !== 'function') {
        throw new Error(`mock route module ${file} has an invalid route: ${JSON.stringify(route)}`);
      }
      const key = `${route.method} ${route.path}`;
      if (seen.has(key)) throw new Error(`duplicate route ${key} (${seen.get(key)} and ${file})`);
      seen.set(key, file);
      routes.push({ ...route, file, segments: route.path.split('/') });
    }
  }
  return routes;
}

// A route with `redact: true` (CE-I3 vendor mocks), and any unmatched request under a vendor prefix, is logged without
// credentials: credential headers and secret-looking body fields (at any depth) and query keys become '[redacted]'.
// Form-encoded bodies are not parsed, so they are not logged at all. Other routes keep their full log entry.
const SECRET_HEADERS = new Set(['authorization', 'proxy-authorization', 'cookie', 'api_access_token', 'x-api-key']);
const SECRET_FIELDS = /secret|token|password|api_key|authorization/i;
const REDACT_PREFIXES = ['/nest/', '/digio/', '/chatwoot/', '/uber/oauth/', '/uber/v1/', '/api/odometer/'];
const redactDeep = (v) =>
  Array.isArray(v) ? v.map(redactDeep) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, SECRET_FIELDS.test(k) ? '[redacted]' : redactDeep(x)])) : v;
function redactEntry(headers, body, query) {
  const h = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, SECRET_HEADERS.has(k.toLowerCase()) ? '[redacted]' : v]));
  const q = Object.fromEntries([...query].map(([k, v]) => [k, SECRET_FIELDS.test(k) ? '[redacted]' : v]));
  return { query: q, headers: h, body: redactDeep(body) };
}

function matchRoute(routes, method, path) {
  const parts = path.split('/');
  // Exact paths win over :param patterns.
  const exact = routes.find((r) => r.method === method && r.path === path);
  if (exact) return { route: exact, params: {} };
  for (const route of routes) {
    if (route.method !== method || route.segments.length !== parts.length) continue;
    const params = {};
    let ok = true;
    for (let i = 0; i < parts.length; i++) {
      const seg = route.segments[i];
      if (seg.startsWith(':')) {
        if (!parts[i]) {
          ok = false;
          break;
        }
        params[seg.slice(1)] = decodeURIComponent(parts[i]);
      } else if (seg !== parts[i]) {
        ok = false;
        break;
      }
    }
    if (ok) return { route, params };
  }
  return null;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('request body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function parseJson(raw) {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function flatHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers)) out[k] = Array.isArray(v) ? v.join(', ') : String(v ?? '');
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function send(res, { status = 200, headers = {}, json, text, chunks } = {}) {
  const out = { ...headers };
  const has = (name) => Object.keys(out).some((k) => k.toLowerCase() === name);
  if (chunks) {
    res.writeHead(status, out);
    for (const chunk of chunks) res.write(chunk);
    res.end();
    return;
  }
  let payload = '';
  if (json !== undefined) {
    payload = JSON.stringify(json);
    if (!has('content-type')) out['content-type'] = 'application/json; charset=utf-8';
  } else if (text !== undefined) {
    payload = String(text);
    if (!has('content-type')) out['content-type'] = 'text/plain; charset=utf-8';
  }
  if (!has('content-length')) out['content-length'] = String(Buffer.byteLength(payload));
  res.writeHead(status, out);
  res.end(payload);
}

const notFound = (res) => send(res, { status: 404, text: 'Not found' });

function validFault(f) {
  return (
    f &&
    typeof f === 'object' &&
    METHODS.has(f.method) &&
    typeof f.path === 'string' &&
    f.path.startsWith('/') &&
    (f.drop === undefined || typeof f.drop === 'boolean') &&
    // a drop fault never answers, so it needs no status
    ((f.drop === true && f.status === undefined) || (Number.isInteger(f.status) && f.status >= 100 && f.status <= 599)) &&
    Number.isInteger(f.times) &&
    f.times > 0 &&
    (f.delayMs === undefined || (Number.isFinite(f.delayMs) && f.delayMs >= 0))
  );
}

/**
 * Starts the mock server on 127.0.0.1. `enabled: false` answers every request 404 `Not found` (as v2's
 * ENABLE_MOCK_APIS gate did). `routesDir` (tests only) replaces scripts/mocks/routes.
 */
export async function startMockServer({ port, enabled, routesDir } = {}) {
  const routes = await loadRoutes(routesDir ?? DEFAULT_ROUTES_DIR);
  const recorded = [];
  let faults = [];
  // /__mock/effects: key → effect; `calls` counts every POST that reached the handler
  let effects = new Map();
  let effectCalls = 0;
  let effectSeq = 0;
  const applyEffect = ({ headers, body }) => {
    effectCalls += 1;
    const key = headers['idempotency-key'] || null;
    const stored = key === null ? undefined : effects.get(key);
    if (stored) return { json: { effect: stored, replayed: true } };
    const effect = { id: ++effectSeq, key, body, at: new Date().toISOString() };
    effects.set(key ?? `__nokey:${effect.id}`, effect);
    return { status: 201, json: { effect, replayed: false } };
  };

  const control = async (method, url, rawBody, res) => {
    if (url.pathname === '/health' && method === 'GET') return send(res, { json: { ok: true } }), true;
    if (url.pathname === '/__mock/requests') {
      if (method === 'GET') {
        const path = url.searchParams.get('path');
        return send(res, { json: path ? recorded.filter((r) => r.path === path) : recorded }), true;
      }
      if (method === 'DELETE') return (recorded.length = 0), send(res, { status: 204 }), true;
    }
    if (url.pathname === '/__mock/faults') {
      if (method === 'POST') {
        const f = parseJson(rawBody);
        if (!validFault(f)) {
          send(res, { status: 400, json: { error: 'fault needs {method, path, status (unless drop), times, delayMs?, body?, drop?}' } });
          return true;
        }
        faults.push({ method: f.method, path: f.path, status: f.status, remaining: f.times, delayMs: f.delayMs ?? 0, body: f.body, drop: f.drop === true });
        return send(res, { status: 204 }), true;
      }
      if (method === 'DELETE') return (faults = []), send(res, { status: 204 }), true;
    }
    if (url.pathname === '/__mock/effects') {
      if (method === 'GET') return send(res, { json: { calls: effectCalls, distinct: effects.size } }), true;
      if (method === 'DELETE') return (effects = new Map()), (effectCalls = 0), send(res, { status: 204 }), true;
    }
    return false;
  };

  const server = createServer(async (req, res) => {
    try {
      if (!enabled) {
        req.resume();
        return notFound(res);
      }
      const method = (req.method ?? 'GET').toUpperCase();
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const rawBody = await readBody(req);
      if (url.pathname === '/health' || url.pathname.startsWith('/__mock/')) {
        if (await control(method, url, rawBody, res)) return;
      }
      const body = parseJson(rawBody);
      const headers = flatHeaders(req.headers);
      const effectRoute = method === 'POST' && url.pathname === '/__mock/effects';
      const match = effectRoute ? { route: { path: url.pathname, handle: applyEffect }, params: {} } : matchRoute(routes, method, url.pathname);
      // a route with `record: false` (a log reader) does not appear in the log it reads
      if (match?.route.record !== false) {
        const log = match?.route.redact || (!match && REDACT_PREFIXES.some((p) => url.pathname.startsWith(p))) ? redactEntry(headers, body, url.searchParams) : { query: Object.fromEntries(url.searchParams), headers, body };
        recorded.push({ method, path: url.pathname, ...log, at: new Date().toISOString() });
        if (recorded.length > MAX_RECORDED) recorded.splice(0, recorded.length - MAX_RECORDED);
      }
      const fault = faults.find((f) => f.method === method && (f.path === url.pathname || (match && f.path === match.route.path)));
      if (fault) {
        fault.remaining -= 1;
        if (fault.remaining <= 0) faults = faults.filter((f) => f !== fault);
        if (fault.delayMs) await sleep(fault.delayMs);
        if (fault.drop) {
          // the request is applied, the answer is lost
          if (match) await match.route.handle({ method, path: url.pathname, params: match.params, query: url.searchParams, headers, body, rawBody });
          req.socket.destroy();
          return;
        }
        const faultBody = fault.body === undefined ? { error: `mock fault ${fault.status}` } : fault.body;
        return send(res, typeof faultBody === 'string' ? { status: fault.status, text: faultBody } : { status: fault.status, json: faultBody });
      }
      if (!match) return notFound(res);

      const out = (await match.route.handle({ method, path: url.pathname, params: match.params, query: url.searchParams, headers, body, rawBody, recorded: () => recorded.slice() })) ?? {};
      if (out.delayMs) await sleep(out.delayMs);
      if (!res.destroyed) send(res, out);
    } catch (err) {
      if (!res.headersSent && !res.destroyed) send(res, { status: err.status ?? 500, json: { error: err.message ?? String(err) } });
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  return {
    url,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeAllConnections();
      }),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.MOCKS_PORT ?? 3004);
  const enabled = process.env.ENABLE_MOCK_APIS === 'true';
  const server = await startMockServer({ port, enabled });
  console.log(`MOCKS_URL=${server.url}`);
  if (!enabled) console.log('ENABLE_MOCK_APIS is not "true": every request answers 404');
  const stop = () => server.close().finally(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
