// Mock upstream for Track E (Inflow). All routes live under /inflow; state is in memory and cleared by
// POST /inflow/_admin/reset.
//
// Lists (each serves the same 250 items {id, name, amount, updated_at}; `updated_at` rises one minute per id, ISO
// `YYYY-MM-DDTHH:MM:SSZ`; `?since=<iso>` keeps only items with updated_at > since; `?bad=<n>` turns item n's `amount`
// into the string "oops" so it violates a number column, I-P2):
//   GET /inflow/items?page=1&size=100        → {data, total}          page pagination (size default 100, max 1000)
//   GET /inflow/offset?offset=0&limit=100    → {data, total}          offset pagination
//   GET /inflow/cursor?cursor=&size=100      → {data, next}           cursor pagination (`next` is null on the last page)
//   GET /inflow/link?page=1&size=100         → {data} + Link: <…?page=2…>; rel="next" (relative URL)
//   GET /inflow/single                       → {data: [all items]}    one call, no pagination
//   GET /inflow/flaky?key=k&page&size        → 429 `Retry-After: 1` the first time a `key` is seen, then like /items
//   GET /inflow/always500                    → 500
//   GET /inflow/big                          → ~6 MB JSON (over the 5 MB response cap)
//   GET /inflow/slow?ms=2000                 → {data: []} after `ms`
//   GET /inflow/redirect-private             → 302 to http://169.254.169.254/ (the SSRF guard must refuse it)
//
// Auth (secret is `inflow-secret-1234`, basic user `inflow`, OAuth client `inflow-client`):
//   GET  /inflow/auth   accepts `X-API-Key: <secret>`, `?api_key=<secret>`, `Authorization: Bearer <secret | issued
//                       token>` or `Authorization: Basic base64(inflow:<secret>)` → 200 {data: [{id: 1}], via};
//                       otherwise 401 {error, received} echoing the credential it got (a careless upstream).
//   GET  /inflow/      the same check at the root (what a connection test calls: baseUrl + "/").
//   POST /inflow/search {q?, ..} echoes the JSON body it got → {data: [{id: 1, name: 'q=<q>', amount: 1}], echoed} (a POST source).
//   POST /inflow/token  client credentials (form or JSON: grant_type, client_id, client_secret, scope) → {access_token,
//                       token_type, expires_in} (`?expires_in=` overrides 3600); a wrong secret → 401, echoing it.
//
// Log and admin (never logged themselves):
//   GET  /inflow/requests?path=/inflow/items → {path, requests: [{query}]}: the query strings the server received for
//        `path` (oldest first) for "was this page fetched twice with the same cursor" assertions. `path` is required
//        and must start with /inflow/ (400 otherwise). Reads the server's request log in-process (`req.recorded()`).
//   POST /inflow/_admin/reset[?count=n]      → n (default 250) fresh items, no flaky keys, no tokens
//   GET  /inflow/_admin/items                → {count, items}
//   POST /inflow/_admin/items {count?, items?} → appends `count` generated items and/or the given items → {count}
//   POST /inflow/_admin/remove {ids: [..]}   → removes those ids → {count}
//   GET  /inflow/_admin/lastQuery?path=…     → {query} of the latest logged request to `path` (null when none)

export const SECRET = 'inflow-secret-1234';
export const BASIC_USER = 'inflow';
export const CLIENT_ID = 'inflow-client';

const BASE_TIME = Date.parse('2026-09-01T00:00:00Z');
const MAX_SIZE = 1000;

const item = (id) => ({
  id,
  name: `item ${id}`,
  amount: id,
  updated_at: new Date(BASE_TIME + (id - 1) * 60_000).toISOString().replace('.000Z', 'Z'),
});
const seedItems = (count = 250) => Array.from({ length: count }, (_, i) => item(i + 1));

let items = seedItems();
let flakySeen = new Set();
let issued = new Set();
let tokenSeq = 0;

const int = (v, dflt, min, max) => {
  if (v === null || v === undefined) return dflt;
  const n = Number(v);
  return Number.isInteger(n) && n >= min ? Math.min(n, max) : dflt;
};

const filtered = (q) => {
  const since = q.get('since');
  const bad = q.get('bad');
  return items
    .filter((r) => since === null || r.updated_at > since)
    .map((r) => (bad !== null && String(r.id) === bad ? { ...r, amount: 'oops' } : r));
};

const pageOf = (req) => {
  const all = filtered(req.query);
  const page = int(req.query.get('page'), 1, 1, Number.MAX_SAFE_INTEGER);
  const size = int(req.query.get('size'), 100, 1, MAX_SIZE);
  return { all, page, size, data: all.slice((page - 1) * size, page * size) };
};

const listHandlers = {
  items(req) {
    const { all, data } = pageOf(req);
    return { json: { data, total: all.length } };
  },
  offset(req) {
    const all = filtered(req.query);
    const offset = int(req.query.get('offset'), 0, 0, Number.MAX_SAFE_INTEGER);
    const limit = int(req.query.get('limit'), 100, 1, MAX_SIZE);
    return { json: { data: all.slice(offset, offset + limit), total: all.length } };
  },
  cursor(req) {
    const all = filtered(req.query);
    const cursor = req.query.get('cursor');
    const size = int(req.query.get('size'), 100, 1, MAX_SIZE);
    const start = cursor ? Number(String(cursor).replace(/^c/, '')) : 0;
    if (!Number.isInteger(start) || start < 0) return { status: 400, json: { error: 'bad cursor' } };
    const end = start + size;
    return { json: { data: all.slice(start, end), next: end < all.length ? `c${end}` : null } };
  },
  link(req) {
    const { all, page, size, data } = pageOf(req);
    if (page * size >= all.length) return { json: { data } };
    const next = new URLSearchParams(req.query);
    next.set('page', String(page + 1));
    next.set('size', String(size));
    return { headers: { link: `<${req.path}?${next.toString()}>; rel="next"` }, json: { data } };
  },
};

const requestedAuth = (req) => {
  const key = req.headers['x-api-key'];
  const authz = req.headers.authorization;
  const q = req.query.get('api_key');
  if (key !== undefined) return { via: 'api_key', received: key, ok: key === SECRET };
  if (q !== null) return { via: 'api_key_query', received: q, ok: q === SECRET };
  if (authz?.startsWith('Bearer ')) {
    const t = authz.slice(7);
    return { via: 'bearer', received: authz, ok: t === SECRET || issued.has(t) };
  }
  if (authz?.startsWith('Basic ')) {
    return { via: 'basic', received: authz, ok: Buffer.from(authz.slice(6), 'base64').toString('utf8') === `${BASIC_USER}:${SECRET}` };
  }
  return { via: 'none', received: '', ok: false };
};

const formOrJson = (req) => {
  if (req.body && typeof req.body === 'object') return req.body;
  return Object.fromEntries(new URLSearchParams(req.rawBody));
};

const authHandler = (req) => {
  const a = requestedAuth(req);
  if (a.ok) return { json: { data: [{ id: 1 }], via: a.via } };
  return { status: 401, json: { error: 'unauthorized', received: a.received } };
};

export default [
  {
    method: 'GET',
    path: '/inflow/requests',
    record: false,
    handle(req) {
      const path = req.query.get('path');
      if (!path || !path.startsWith('/inflow/')) return { status: 400, json: { error: 'path is required and must start with /inflow/' } };
      return { json: { path, requests: req.recorded().filter((r) => r.path === path).map((r) => ({ query: r.query })) } };
    },
  },

  { method: 'GET', path: '/inflow/items', handle: listHandlers.items },
  { method: 'GET', path: '/inflow/offset', handle: listHandlers.offset },
  { method: 'GET', path: '/inflow/cursor', handle: listHandlers.cursor },
  { method: 'GET', path: '/inflow/link', handle: listHandlers.link },
  { method: 'GET', path: '/inflow/single', handle: (req) => ({ json: { data: filtered(req.query) } }) },
  {
    method: 'GET',
    path: '/inflow/flaky',
    handle(req) {
      const key = req.query.get('key') ?? '';
      if (!flakySeen.has(key)) {
        flakySeen.add(key);
        return { status: 429, headers: { 'retry-after': '1' }, json: { error: 'slow down' } };
      }
      return listHandlers.items(req);
    },
  },
  { method: 'GET', path: '/inflow/always500', handle: () => ({ status: 500, json: { error: 'boom' } }) },
  { method: 'GET', path: '/inflow/big', handle: () => ({ json: { data: [], pad: 'x'.repeat(6 * 1024 * 1024) } }) },
  {
    method: 'GET',
    path: '/inflow/slow',
    handle: (req) => ({ delayMs: int(req.query.get('ms'), 1000, 0, 60_000), json: { data: [] } }),
  },
  { method: 'GET', path: '/inflow/redirect-private', handle: () => ({ status: 302, headers: { location: 'http://169.254.169.254/' }, text: '' }) },

  { method: 'GET', path: '/inflow/auth', handle: authHandler },
  { method: 'GET', path: '/inflow/', handle: authHandler },
  {
    method: 'POST',
    path: '/inflow/search',
    handle: (req) => ({ json: { data: [{ id: 1, name: `q=${req.body?.q ?? ''}`, amount: 1 }], echoed: req.body } }),
  },
  {
    method: 'POST',
    path: '/inflow/token',
    handle(req) {
      const b = formOrJson(req);
      if (b.grant_type !== 'client_credentials' || b.client_id !== CLIENT_ID || b.client_secret !== SECRET) {
        return { status: 401, json: { error: 'invalid_client', received: String(b.client_secret ?? '') } };
      }
      const token = `tok-${++tokenSeq}-${Math.random().toString(36).slice(2, 10)}`;
      issued.add(token);
      return { json: { access_token: token, token_type: 'Bearer', expires_in: int(req.query.get('expires_in'), 3600, 1, 86_400) } };
    },
  },

  {
    method: 'POST',
    path: '/inflow/_admin/reset',
    record: false,
    handle(req) {
      items = seedItems(int(req.query.get('count'), 250, 0, 100_000));
      flakySeen = new Set();
      issued = new Set();
      tokenSeq = 0;
      return { json: { count: items.length } };
    },
  },
  { method: 'GET', path: '/inflow/_admin/items', record: false, handle: () => ({ json: { count: items.length, items } }) },
  {
    method: 'POST',
    path: '/inflow/_admin/items',
    record: false,
    handle(req) {
      const b = req.body ?? {};
      const start = items.reduce((m, r) => Math.max(m, r.id), 0);
      for (let i = 1; i <= int(b.count, 0, 0, 100_000); i++) items.push(item(start + i));
      if (Array.isArray(b.items)) items.push(...b.items);
      return { json: { count: items.length } };
    },
  },
  {
    method: 'POST',
    path: '/inflow/_admin/remove',
    record: false,
    handle(req) {
      const ids = new Set(Array.isArray(req.body?.ids) ? req.body.ids : []);
      items = items.filter((r) => !ids.has(r.id));
      return { json: { count: items.length } };
    },
  },
  {
    method: 'GET',
    path: '/inflow/_admin/lastQuery',
    record: false,
    handle(req) {
      const path = req.query.get('path');
      if (!path || !path.startsWith('/inflow/')) return { status: 400, json: { error: 'path is required and must start with /inflow/' } };
      const last = req.recorded().filter((r) => r.path === path).at(-1);
      return { json: { query: last ? last.query : null } };
    },
  },
];
