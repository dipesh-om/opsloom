// Mock feeds of the demo (Track I Task 10a; 02-interfaces §11.4). Every list is deterministic.
//   GET  /gps/dead-km?day&page&size      → one item per seeded gps_device_id {log_id, gps_device_id, day, dead_km, vendor}
//                                          (day defaults to yesterday IST)
//   GET  /idfy/challans?since&page&size  → 20 challans CH-FEED-01… {challan_no, registration, offence_at, amount, location,
//                                          updated_at}; `?bad=<n>` makes item n's `amount` a non-number
//   GET  /cashfree/terminals             → {items: {terminal_id, agent_mobile, updated_at}[]}
//   GET  /cashfree/transactions?since    → {items: {txn_id, terminal_id, amount, at, upi_tn}[]}; `upi_tn` is `tn=<registration>`;
//                                          the last few sit on an unmapped terminal
//   POST /cashfree/_admin/relink         {terminal_id, agent_mobile} changes a terminal's agent (404 for an unknown terminal)
//   POST /esign/status                   {dp_code} → {signed}; false for codes ending 0000
//   POST /razorpay/_admin/deliver        {url, secret, payments: {dp_code?, contact?, amount, method, key?}[]} posts one
//                                          (ids derive from the payment's content and batch position: give distinct payments in
//                                          different batches a distinct `key`) `payment.captured` event per payment to `url` (x-wb-secret, a fresh Idempotency-Key)
//                                          → {delivered, failed, ids, sent, results}
//   POST /repayments/_admin/deliver      {url, secret, rows, idempotencyKey?} posts one body per row; key `<idempotencyKey>:<i>`
//                                          when given (a replay reuses it), else fresh → {delivered, failed, sent, results}
//   POST /feeds/_admin/reset             clears relinks
import { createHash, randomUUID } from 'node:crypto';
import { VEHICLE_COUNT, addDays, isDay, istDay, istStamp, mulberry32, paginate, round, salariedPhone, sinceMs, vehicleAt } from '../lib/feed-data.mjs';

const CHALLAN_COUNT = 20;
const TERMINAL_COUNT = 20;
const TXN_COUNT = 32;
const UNMAPPED_FROM = 29; // transactions 29… sit on CFT-0099, which no terminal row maps
const LOCATIONS = ['MG Road', 'Hinjewadi Phase 1', 'Andheri East', 'Outer Ring Road', 'Kharadi Bypass'];

const state = { relinks: new Map(), relinkSeq: 0 };
const reset = () => {
  state.relinks = new Map();
  state.relinkSeq = 0;
};

const pad = (n, w = 4) => String(n).padStart(w, '0');
const bad = (json) => ({ status: 400, json });
const paged = (items, query) => {
  const out = paginate(items, query);
  return out ? { json: out } : bad({ error: 'page and size must be positive integers (size at most 500)' });
};

function deadKm(day) {
  const compact = day.replaceAll('-', '');
  return Array.from({ length: VEHICLE_COUNT }, (_, k) => {
    const n = k + 1;
    const rand = mulberry32(Number(compact) * 100 + n);
    const v = vehicleAt(n);
    // ≈ 30% of vehicle-days go above the 15 km free allowance
    const km = rand() < 0.3 ? 16 + rand() * 14 : rand() * 15;
    return { log_id: `GPSLOG-${compact}-${pad(n)}`, gps_device_id: v.gps_device_id, day, dead_km: round(km, 1), vendor: v.vendor };
  });
}

function challans(now) {
  const today = istDay(now);
  return Array.from({ length: CHALLAN_COUNT }, (_, k) => {
    const n = k + 1;
    const rand = mulberry32(5000 + n);
    const offence = istStamp(addDays(today, -1 - Math.floor(rand() * 3)), 8 * 60 + Math.floor(rand() * 12 * 60));
    return {
      challan_no: `CH-FEED-${pad(n, 2)}`,
      registration: vehicleAt(1 + Math.floor(rand() * VEHICLE_COUNT)).registration,
      offence_at: offence,
      amount: 500 * (1 + Math.floor(rand() * 4)),
      location: LOCATIONS[n % LOCATIONS.length],
      // strictly increasing in n, so a cursor reader pages the list in order
      updated_at: new Date(Date.parse(istStamp(today, 0)) + n * 60_000).toISOString(),
    };
  });
}

function terminals(now) {
  const base = istStamp(addDays(istDay(now), -1), 0);
  return Array.from({ length: TERMINAL_COUNT }, (_, k) => {
    const id = `CFT-${pad(k + 1)}`;
    const relink = state.relinks.get(id);
    return { terminal_id: id, agent_mobile: relink?.agent_mobile ?? salariedPhone(k + 1), updated_at: relink?.updated_at ?? new Date(Date.parse(base)).toISOString() };
  });
}

function transactions(now) {
  const today = istDay(now);
  const list = Array.from({ length: TXN_COUNT }, (_, k) => {
    const n = k + 1;
    const rand = mulberry32(6000 + n);
    return {
      txn_id: `CFTX-${pad(n)}`,
      terminal_id: n < UNMAPPED_FROM ? `CFT-${pad((n % TERMINAL_COUNT) + 1)}` : 'CFT-0099',
      amount: 50 * (2 + Math.floor(rand() * 28)),
      at: istStamp(addDays(today, -1 - (n % 10)), 7 * 60 + Math.floor(rand() * 14 * 60)),
      upi_tn: `tn=${vehicleAt(1 + Math.floor(rand() * VEHICLE_COUNT)).registration}`,
    };
  });
  // ordered by the cursor field (`at`), ties by id
  return list.sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.txn_id.localeCompare(b.txn_id));
}

function validDelivery(body, list) {
  if (body === null || typeof body !== 'object') return 'Send JSON';
  let url;
  try {
    url = new URL(body.url);
  } catch {
    return 'url must be an absolute http(s) URL';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'url must be an absolute http(s) URL';
  if (typeof body.secret !== 'string' || !body.secret) return 'secret is required';
  if (!Array.isArray(body[list])) return `${list} must be an array`;
  if (list === 'payments' && !body.payments.every((p) => p && typeof p === 'object' && Number.isFinite(p.amount) && typeof p.method === 'string' && p.method)) return 'every payment needs a numeric amount and a method';
  if (list === 'rows' && !body.rows.every((r) => r && typeof r === 'object' && !Array.isArray(r))) return 'every row must be an object';
  return null;
}

async function deliver(url, secret, key, payload) {
  try {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-wb-secret': secret, 'Idempotency-Key': key }, body: JSON.stringify(payload), signal: AbortSignal.timeout(10_000) });
    await res.arrayBuffer();
    return { key, status: res.status, ok: res.ok };
  } catch (err) {
    return { key, status: 0, ok: false, error: String(err.cause?.code ?? err.message) };
  }
}

const summary = (results, extra) => ({ delivered: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length, ...extra, results });

export default [
  {
    method: 'GET',
    path: '/gps/dead-km',
    handle(req) {
      const day = req.query.get('day') ?? addDays(istDay(Date.now()), -1);
      return isDay(day) ? paged(deadKm(day), req.query) : bad({ error: 'day must be YYYY-MM-DD' });
    },
  },
  {
    method: 'GET',
    path: '/idfy/challans',
    handle(req) {
      const since = sinceMs(req.query);
      if (Number.isNaN(since)) return bad({ error: 'since must be an ISO timestamp' });
      const items = challans(Date.now()).filter((c) => since === undefined || Date.parse(c.updated_at) > since);
      const out = paged(items, req.query);
      const n = req.query.has('bad') ? Number(req.query.get('bad')) : null;
      if (n !== null && out.json?.items) for (const c of out.json.items) if (c.challan_no === `CH-FEED-${pad(n, 2)}`) c.amount = 'not-a-number';
      return out;
    },
  },
  { method: 'GET', path: '/cashfree/terminals', handle: () => ({ json: { items: terminals(Date.now()) } }) },
  {
    method: 'GET',
    path: '/cashfree/transactions',
    handle(req) {
      const since = sinceMs(req.query);
      if (Number.isNaN(since)) return bad({ error: 'since must be an ISO timestamp' });
      return { json: { items: transactions(Date.now()).filter((t) => since === undefined || Date.parse(t.at) > since) } };
    },
  },
  {
    method: 'POST',
    path: '/cashfree/_admin/relink',
    handle(req) {
      const { terminal_id: id, agent_mobile: mobile } = req.body ?? {};
      if (typeof id !== 'string' || typeof mobile !== 'string' || !mobile) return bad({ error: 'terminal_id and agent_mobile are required' });
      if (!terminals(Date.now()).some((t) => t.terminal_id === id)) return { status: 404, json: { error: 'unknown terminal' } };
      // at least 1 s after the base and after the previous relink, so an incremental reader sees every change
      const updated = new Date(Date.now() + 1000 * ++state.relinkSeq).toISOString();
      state.relinks.set(id, { agent_mobile: mobile, updated_at: updated });
      return { json: { ok: true, terminal_id: id, agent_mobile: mobile } };
    },
  },
  {
    method: 'POST',
    path: '/esign/status',
    handle(req) {
      const code = req.body?.dp_code;
      return typeof code === 'string' && code ? { json: { signed: !code.endsWith('0000') } } : bad({ error: 'dp_code is required' });
    },
  },
  {
    method: 'POST',
    path: '/razorpay/_admin/deliver',
    async handle(req) {
      const problem = validDelivery(req.body, 'payments');
      if (problem) return bad({ error: problem });
      const { url, secret, payments } = req.body;
      const ids = [];
      const results = [];
      const sent = [];
      for (const p of payments) {
        // derived from the payment and its position, so redelivering the same batch reuses the ids (the upsert key)
        const id = `pay_FEED${createHash('sha1').update(`${p.key ?? ''}|${p.dp_code ?? ''}|${p.contact ?? ''}|${p.amount}|${p.method}|${sent.length}`).digest('hex').slice(0, 12)}`;
        const createdAt = Math.floor(Date.now() / 1000);
        const entity = { id, entity: 'payment', amount: p.amount, currency: 'INR', status: 'captured', method: p.method, created_at: createdAt, notes: p.dp_code ? { dp_code: p.dp_code } : {} };
        if (p.contact) entity.contact = p.contact;
        const event = { entity: 'event', account_id: 'acc_mock', event: 'payment.captured', created_at: createdAt, payload: { payment: { entity } } };
        ids.push(id);
        sent.push(p);
        results.push({ id, ...(await deliver(url, secret, randomUUID(), event)) });
      }
      return { json: summary(results, { ids, sent }) };
    },
  },
  {
    method: 'POST',
    path: '/repayments/_admin/deliver',
    async handle(req) {
      const problem = validDelivery(req.body, 'rows');
      if (problem) return bad({ error: problem });
      const { url, secret, rows, idempotencyKey } = req.body;
      const results = [];
      for (const [i, row] of rows.entries()) results.push(await deliver(url, secret, idempotencyKey ? `${idempotencyKey}:${i}` : randomUUID(), row));
      return { json: summary(results, { sent: rows }) };
    },
  },
  { method: 'POST', path: '/feeds/_admin/reset', handle: () => (reset(), { json: { ok: true } }) },
];
