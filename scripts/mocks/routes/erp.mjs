// Mock ERP (Track D Task 11; 02 §11.4): the read-only endpoints the pre-transition API checks call.
//   GET /erp/credit?vendor=X  → {vendor, limit, ok}; `ok` is false for vendors whose id starts with BAD (limit 0)
//   GET /erp/slow[?ms=N]      → sleeps N ms (default 15000, at most 20000), then {ok: true} (a pre-call with a short timeout must give up first)
//   POST /erp/vendors[?fail=N] (Task 13) creates a vendor, idempotent on the `Idempotency-Key` header: the same key returns the same
//                             `{erp_id}` and only the first success counts as `created`; every call counts in `calls`. `fail=N` answers
//                             503 to the first N calls OF THAT KEY (they create nothing). A request without a key always creates.
//   GET  /erp/stats/:key      → {calls, created} of that key (zeros for an unknown key)
// Task 13b, on POST /erp/vendors and POST /erp/notes:
//   ?delayMs=N                answers after N ms on EVERY call (at most 20000)
//   ?delayMsOnce=N            (vendors) waits N ms on the first call of an Idempotency-Key only
//   ?status=CODE[&retryAfter=S] answers CODE (with a Retry-After header of S seconds) instead of creating; the call still counts
//   GET|DELETE /erp/requests  the captured {key, path, query, body, authorization} of both POST routes, oldest first (DELETE clears, 204);
//                             `authorization` is the request's Authorization header (null when absent): tests assert a secret WAS sent
//   ?echoAuth=1 (with ?status)  the forced-status body also echoes the received Authorization header as `authorization`, like a sloppy
//                             upstream that reflects its request (the caller's scrubbing must hide it)
//   POST /erp/notes           NOT idempotent: every call counts and creates a new `{note_id}`, whatever the Idempotency-Key
//   GET|DELETE /erp/notes/stats|/erp/notes  → {calls}; DELETE /erp/notes resets the counter

const SLOW_MS = 15_000;
const SLOW_MAX_MS = 20_000;

function slowMs(req) {
  const n = Number(req?.query?.get('ms') ?? SLOW_MS);
  return Number.isFinite(n) && n >= 0 ? Math.min(n, SLOW_MAX_MS) : SLOW_MS;
}

/** Waiting time of a `?name=N` query value: 0 when absent or not a number, at most SLOW_MAX_MS. */
function delayOf(req, name) {
  const n = Number(req.query.get(name) ?? 0);
  return Number.isFinite(n) && n > 0 ? Math.min(n, SLOW_MAX_MS) : 0;
}

/** `?status=CODE[&retryAfter=S]` as a response, or null. */
function forcedStatus(req, delayMs) {
  const status = Number.parseInt(req.query.get('status') ?? '', 10);
  if (!Number.isInteger(status) || status < 100 || status > 599) return null;
  const retryAfter = req.query.get('retryAfter');
  const echo = req.query.get('echoAuth') ? { authorization: req.headers.authorization ?? null } : {};
  return { status, delayMs, ...(retryAfter ? { headers: { 'Retry-After': String(retryAfter) } } : {}), json: { error: 'mock erp forced status', status, ...echo } };
}

/** Captured bodies of the two POST routes (bounded: a long-running mock must not grow without bound). */
const requests = [];
const MAX_REQUESTS = 1000;
function capture(req, key) {
  requests.push({ key, path: req.path, query: Object.fromEntries(req.query), body: req.body, authorization: req.headers.authorization ?? null });
  if (requests.length > MAX_REQUESTS) requests.shift();
}

let noteCalls = 0;
let noteSeq = 0;

/** Idempotency-Key → {calls, created, erpId}. */
const vendorsByKey = new Map();
let vendorSeq = 0;
let keylessSeq = 0;

export default [
  {
    method: 'GET',
    path: '/erp/credit',
    handle(req) {
      const vendor = (req.query.get('vendor') ?? '').trim();
      if (vendor === '') return { status: 400, json: { error: 'vendor is required' } };
      const bad = vendor.toUpperCase().startsWith('BAD');
      return { json: { vendor, limit: bad ? 0 : 50_000, ok: !bad } };
    },
  },
  {
    method: 'GET',
    path: '/erp/slow',
    handle(req) {
      return { delayMs: slowMs(req), json: { ok: true } };
    },
  },
  {
    method: 'POST',
    path: '/erp/vendors',
    handle(req) {
      const key = req.headers['idempotency-key'] || `__nokey:${++keylessSeq}`;
      const entry = vendorsByKey.get(key) ?? { calls: 0, created: 0, erpId: null };
      vendorsByKey.set(key, entry);
      entry.calls += 1;
      capture(req, key);
      const delayMs = delayOf(req, 'delayMs') + (entry.calls === 1 ? delayOf(req, 'delayMsOnce') : 0);
      const forced = forcedStatus(req, delayMs);
      if (forced) return forced;
      const fail = Number.parseInt(req.query.get('fail') ?? '0', 10);
      if (Number.isFinite(fail) && entry.calls <= fail) return { status: 503, delayMs, json: { error: 'mock erp failing', calls: entry.calls } };
      if (entry.erpId === null) {
        entry.erpId = `ERP-${String(++vendorSeq).padStart(5, '0')}`;
        entry.created = 1;
      }
      return { delayMs, json: { erp_id: entry.erpId } };
    },
  },
  {
    method: 'GET',
    path: '/erp/stats/:key',
    handle(req) {
      const e = vendorsByKey.get(req.params.key);
      return { json: { calls: e?.calls ?? 0, created: e?.created ?? 0 } };
    },
  },
  {
    method: 'POST',
    path: '/erp/notes',
    handle(req) {
      noteCalls += 1;
      capture(req, req.headers['idempotency-key'] ?? null);
      const delayMs = delayOf(req, 'delayMs');
      const forced = forcedStatus(req, delayMs);
      if (forced) return forced;
      return { delayMs, json: { note_id: `NOTE-${String(++noteSeq).padStart(5, '0')}` } };
    },
  },
  {
    method: 'GET',
    path: '/erp/notes/stats',
    handle() {
      return { json: { calls: noteCalls } };
    },
  },
  {
    method: 'DELETE',
    path: '/erp/notes',
    handle() {
      noteCalls = 0;
      return { status: 204 };
    },
  },
  {
    method: 'GET',
    path: '/erp/requests',
    handle() {
      return { json: requests };
    },
  },
  {
    method: 'DELETE',
    path: '/erp/requests',
    handle() {
      requests.length = 0;
      return { status: 204 };
    },
  },
];
