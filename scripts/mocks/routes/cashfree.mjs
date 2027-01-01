// Mock Cashfree terminal QR (Track H Task 6; 02-interfaces §13.8). In-memory, one state shared by both base prefixes
// (production `/cashfree/pg` and sandbox `/cashfree-sandbox/pg`, so a test can tell which one a connector called by the path).
// Every call needs `x-api-version`, `x-client-id` and `x-client-secret` (any non-empty values; 401 otherwise). Terminals and
// orders belong to the client id that created them (a terminal seeded without one is visible to every client id).
//   GET   {P}/terminal/:cfTerminalId              the terminal (UNVERIFIED shape, A4); 404 when unknown to this client id
//   GET   {P}/terminal/qrcodes?cf_terminal_id=    [] or [{cf_terminal_id, terminal_id, qr_code}] (the documented fallback lookup)
//   POST  {P}/orders                              create (rupees; order_id unique: a repeat is 409 order_already_exists)
//   GET   {P}/orders/:orderId                     one order (order_status ACTIVE | PAID | EXPIRED | TERMINATED)
//   PATCH {P}/orders/:orderId {order_status:'TERMINATED'}   ACTIVE -> TERMINATED, else 400
//   GET   {P}/orders/:orderId/payments            the order's payments, a JSON list (UNVERIFIED shape: A-PG2-1), rupees
//   GET   {P}/orders/:orderId/refunds             the order's refunds, a JSON list (docs shape; PAY-GAP-7), rupees; made by the admin refund/:id
//   POST  {P}/terminal/transactions               {cf_order_id, cf_terminal_id, payment_method:'QR_CODE'} -> QR (upi:// payment_url, base64 PNG)
// POST /orders and POST /terminal/transactions need a UUID `x-idempotency-key`; the same key with the same body replays the
// stored answer, with a different body it is 422 (like Cashfree).
// Admin (never needs headers):
//   POST   /__mock/cashfree/terminals {cf_terminal_id, terminal_id?, terminal_type?='AGENT', terminal_status?='PENDING', client_id?, ...}
//   POST   /__mock/cashfree/activate/:terminalId  (cf_terminal_id or terminal_id) -> ACTIVE
//   POST   /__mock/cashfree/pay/:orderId {amount (rupees), utr?}   full amount -> PAID; less -> stays ACTIVE (never partial)
//   POST   /__mock/cashfree/rate-limit {pathIncludes, times, retry}   the next `times` matching calls answer 429 with x-ratelimit-retry
//   POST   /__mock/cashfree/forget-idempotency    drop the stored idempotent answers (a retry then meets the 409 duplicate)
//   POST   /__mock/cashfree/lookup-mode {mode: 'normal' | 'qrcodes-only'}   qrcodes-only: GET /terminal/:id always 404
//   GET    /__mock/cashfree/state                 {terminals, orders}
//   DELETE /__mock/cashfree/state                 reset everything
//   POST   /__mock/cashfree/deliver {secret, type, orderId, ...}   a signed webhook (see lib/webhook-delivery.mjs; also {timestamp, amount, terminal})
//          base64 HMAC-SHA256 of (x-webhook-timestamp + raw body) in x-webhook-signature (A9, A15: epoch milliseconds)
import { randomUUID } from 'node:crypto';
import { flipBodyByte, flipSignature, hmac, respond } from '../lib/webhook-delivery.mjs';

const PREFIXES = ['/cashfree/pg', '/cashfree-sandbox/pg'];
const MIN_EXPIRY_MS = 15 * 60 * 1000; // Cashfree wants at least 15 minutes (A17), checked with no slack (the platform adds its own margin)
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// a valid 1x1 PNG, base64 (stands for the QR image)
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

const fresh = () => ({ terminals: new Map(), orders: new Map(), idem: new Map(), limits: [], mode: 'normal', seq: 0 });
let st = fresh();

const fail = (status, code, message, type = 'invalid_request_error') => ({ status, json: { message, code, type } });

function headerProblem(req) {
  const h = req.headers;
  if (!h['x-client-id'] || !h['x-client-secret']) return fail(401, 'authentication_failed', 'Authentication failed', 'authentication_error');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(h['x-api-version'] ?? '')) return fail(400, 'api_version_invalid', 'x-api-version is missing or invalid');
  return null;
}

function limited(req) {
  const l = st.limits.find((x) => req.path.includes(x.pathIncludes) && x.times > 0);
  if (!l) return null;
  l.times -= 1;
  return { status: 429, headers: { 'x-ratelimit-retry': String(l.retry) }, json: { message: 'rate limit exceeded', code: 'rate_limit_error', type: 'rate_limit_error' } };
}

const visible = (t, clientId) => t.client_id === null || t.client_id === clientId;
const terminalView = ({ client_id: _c, ...t }) => t;
const findTerminal = (id, clientId) => {
  const t = st.terminals.get(id) ?? [...st.terminals.values()].find((x) => x.terminal_id === id);
  return t && visible(t, clientId) ? t : null;
};

function expire(o) {
  if (o.order_status === 'ACTIVE' && new Date(o.order_expiry_time).getTime() <= Date.now()) o.order_status = 'EXPIRED';
}
const orderView = ({ client_id: _c, qr: _q, ...o }) => o;

/** Wraps a handler: headers, rate limit, then (for the two POSTs) the idempotency store. */
const guarded = (fn, { idempotent = false } = {}) => (req) => {
  const bad = headerProblem(req);
  if (bad) return bad;
  const rl = limited(req);
  if (rl) return rl;
  if (!idempotent) return fn(req);
  const key = req.headers['x-idempotency-key'];
  if (!key || !UUID_RE.test(key)) return fail(400, 'idempotency_key_invalid', 'x-idempotency-key must be a UUID');
  const id = `${req.path.replace(/^\/cashfree(-sandbox)?\/pg/, '')}:${key}`;
  const body = JSON.stringify(req.body);
  const seen = st.idem.get(id);
  if (seen) return seen.body === body ? seen.out : fail(422, 'idempotency_key_reused', 'The idempotency key was used with a different request body');
  const out = fn(req);
  if (out.status === undefined || (out.status >= 200 && out.status < 300)) st.idem.set(id, { body, out });
  return out;
};

function createOrder(req) {
  const b = req.body;
  if (!b || typeof b !== 'object') return fail(400, 'request_failed', 'The request body is invalid');
  if (typeof b.order_id !== 'string' || !/^[A-Za-z0-9_-]{1,45}$/.test(b.order_id)) return fail(400, 'order_id_invalid', 'order_id is invalid');
  const amount = typeof b.order_amount === 'string' && /^\d+(\.\d{1,2})?$/.test(b.order_amount) ? Number(b.order_amount) : b.order_amount;
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 1 || Math.abs(amount * 100 - Math.round(amount * 100)) > 1e-6) return fail(400, 'order_amount_invalid', 'order_amount must be at least 1.00 with at most 2 decimals');
  if (b.order_currency !== 'INR') return fail(400, 'order_currency_invalid', 'order_currency must be INR');
  const c = b.customer_details;
  if (!c || typeof c.customer_id !== 'string' || !c.customer_id || typeof c.customer_phone !== 'string' || !c.customer_phone) return fail(400, 'customer_details_invalid', 'customer_details needs customer_id and customer_phone');
  const exp = new Date(b.order_expiry_time).getTime();
  if (!Number.isFinite(exp) || exp < Date.now() + MIN_EXPIRY_MS) return fail(400, 'order_expiry_time_invalid', 'order_expiry_time must be at least 15 minutes from now');
  if (b.order_note !== undefined && (typeof b.order_note !== 'string' || b.order_note.length < 3 || b.order_note.length > 200)) return fail(400, 'order_note_invalid', 'order_note must be 3 to 200 characters');
  const t = b.terminal && typeof b.terminal.cf_terminal_id === 'string' ? findTerminal(b.terminal.cf_terminal_id, req.headers['x-client-id']) : null;
  if (!t) return fail(400, 'terminal_not_found', 'The terminal does not exist');
  if (t.terminal_status !== 'ACTIVE') return fail(400, 'terminal_not_active', 'The terminal is not active');
  if (st.orders.has(b.order_id)) return fail(409, 'order_already_exists', 'Order with given order_id already exists');
  const o = {
    cf_order_id: String(2_100_000_000 + ++st.seq),
    order_id: b.order_id,
    entity: 'order',
    order_currency: 'INR',
    order_amount: amount,
    order_status: 'ACTIVE',
    order_expiry_time: new Date(exp).toISOString(),
    order_note: b.order_note ?? null,
    customer_details: c,
    order_tags: b.order_tags ?? null,
    terminal_data: { cf_terminal_id: t.cf_terminal_id, terminal_id: t.terminal_id, terminal_type: t.terminal_type },
    created_at: new Date().toISOString(),
    payments: [],
    refunds: [],
    client_id: req.headers['x-client-id'],
    qr: null,
  };
  st.orders.set(o.order_id, o);
  return { json: orderView(o) };
}

const orderOf = (req) => {
  const o = st.orders.get(req.params.id);
  return o && o.client_id === req.headers['x-client-id'] ? o : null;
};
const noOrder = () => fail(404, 'order_not_found', 'Order does not exist');

function createQr(req) {
  const b = req.body;
  if (!b || typeof b !== 'object') return fail(400, 'request_failed', 'The request body is invalid');
  if (b.payment_method !== 'QR_CODE') return fail(400, 'payment_method_invalid', 'payment_method must be QR_CODE');
  const o = [...st.orders.values()].find((x) => x.cf_order_id === String(b.cf_order_id) && x.client_id === req.headers['x-client-id']);
  if (!o) return noOrder();
  expire(o);
  if (o.order_status !== 'ACTIVE') return fail(400, 'order_not_active', `The order is ${o.order_status}`);
  if (b.cf_terminal_id !== o.terminal_data.cf_terminal_id) return fail(400, 'terminal_mismatch', 'The terminal is not the one of the order');
  const t = findTerminal(o.terminal_data.cf_terminal_id, req.headers['x-client-id']);
  if (!t || t.terminal_status !== 'ACTIVE') return fail(400, 'terminal_not_active', 'The terminal is not active');
  o.qr ??= { cf_payment_id: String(7_100_000_000 + ++st.seq) };
  const vpa = t.terminal_vpa ?? 'mock@cashfree';
  return {
    json: {
      cf_payment_id: o.qr.cf_payment_id,
      payment_method: 'upi',
      channel: 'qrcode',
      payment_url: `upi://pay?pa=${encodeURIComponent(vpa)}&pn=Mock&am=${o.order_amount.toFixed(2)}&tr=${encodeURIComponent(o.order_id)}&cu=INR`,
      qrcode: PNG_B64,
      timeout: Math.max(0, Math.floor((new Date(o.order_expiry_time).getTime() - Date.now()) / 1000)),
    },
  };
}

const routes = [];
for (const P of PREFIXES) {
  routes.push(
    {
      method: 'GET',
      path: `${P}/terminal/qrcodes`,
      handle: guarded((req) => {
        const t = findTerminal(req.query.get('cf_terminal_id') ?? '', req.headers['x-client-id']);
        return { json: t ? [{ cf_terminal_id: t.cf_terminal_id, terminal_id: t.terminal_id, qr_code: `upi://pay?pa=${t.terminal_vpa ?? 'mock@cashfree'}&pn=Mock` }] : [] };
      }),
    },
    {
      method: 'GET',
      path: `${P}/terminal/:id`,
      handle: guarded((req) => {
        const t = st.mode === 'qrcodes-only' ? null : findTerminal(req.params.id, req.headers['x-client-id']);
        return t ? { json: terminalView(t) } : fail(404, 'terminal_not_found', 'Terminal does not exist');
      }),
    },
    { method: 'POST', path: `${P}/terminal/transactions`, handle: guarded(createQr, { idempotent: true }) },
    { method: 'POST', path: `${P}/orders`, handle: guarded(createOrder, { idempotent: true }) },
    {
      method: 'GET',
      path: `${P}/orders/:id`,
      handle: guarded((req) => {
        const o = orderOf(req);
        if (!o) return noOrder();
        expire(o);
        return { json: orderView(o) };
      }),
    },
    {
      method: 'GET',
      path: `${P}/orders/:id/payments`,
      handle: guarded((req) => {
        const o = orderOf(req);
        return o ? { json: o.payments } : noOrder();
      }),
    },
    {
      method: 'GET',
      path: `${P}/orders/:id/refunds`,
      handle: guarded((req) => {
        const o = orderOf(req);
        return o ? { json: o.refunds } : noOrder();
      }),
    },
    {
      method: 'PATCH',
      path: `${P}/orders/:id`,
      handle: guarded((req) => {
        const o = orderOf(req);
        if (!o) return noOrder();
        expire(o);
        if (req.body?.order_status !== 'TERMINATED') return fail(400, 'order_status_invalid', 'order_status must be TERMINATED');
        if (o.order_status !== 'ACTIVE') return fail(400, 'order_status_invalid', `The order is ${o.order_status}`);
        o.order_status = 'TERMINATED';
        return { json: orderView(o) };
      }),
    },
  );
}

const admin = (path, method, handle) => ({ method, path: `/__mock/cashfree/${path}`, handle });
routes.push(
  admin('terminals', 'POST', (req) => {
    const b = req.body ?? {};
    if (typeof b.cf_terminal_id !== 'string' || !b.cf_terminal_id) return { status: 400, json: { error: 'cf_terminal_id is required' } };
    const t = {
      cf_terminal_id: b.cf_terminal_id,
      terminal_id: b.terminal_id ?? `T_${b.cf_terminal_id}`,
      terminal_name: b.terminal_name ?? 'Mock driver',
      terminal_phone_no: b.terminal_phone_no ?? '9000000019',
      terminal_email: b.terminal_email ?? null,
      terminal_type: b.terminal_type ?? 'AGENT',
      terminal_status: b.terminal_status ?? 'PENDING',
      terminal_vpa: b.terminal_vpa ?? null,
      client_id: b.client_id ?? null,
    };
    st.terminals.set(t.cf_terminal_id, t);
    return { status: 201, json: terminalView(t) };
  }),
  admin('activate/:id', 'POST', (req) => {
    const t = st.terminals.get(req.params.id) ?? [...st.terminals.values()].find((x) => x.terminal_id === req.params.id);
    if (!t) return { status: 404, json: { error: 'unknown terminal' } };
    t.terminal_status = 'ACTIVE';
    return { json: terminalView(t) };
  }),
  admin('pay/:id', 'POST', (req) => {
    const o = st.orders.get(req.params.id);
    const amount = req.body?.amount;
    if (!o) return { status: 404, json: { error: 'unknown order' } };
    if (typeof amount !== 'number' || !(amount > 0)) return { status: 400, json: { error: 'amount must be a positive number (rupees)' } };
    expire(o);
    if (o.order_status !== 'ACTIVE') return { status: 400, json: { error: `order is ${o.order_status}` } };
    o.payments.push({ cf_payment_id: String(7_200_000_000 + ++st.seq), payment_amount: amount, payment_currency: 'INR', is_captured: true, utr: req.body?.utr ?? null, payment_status: 'SUCCESS' });
    // a terminal order is never partially paid: a lower amount leaves it ACTIVE
    const full = Math.round(amount * 100) === Math.round(o.order_amount * 100);
    if (full) o.order_status = 'PAID';
    return { json: { ...orderView(o), underpaid: !full } };
  }),
  // a (dashboard) refund of the order's last payment: {amount (rupees), status?, currency?}
  admin('refund/:id', 'POST', (req) => {
    const o = st.orders.get(req.params.id);
    const amount = req.body?.amount;
    if (!o) return { status: 404, json: { error: 'unknown order' } };
    if (typeof amount !== 'number' || !(amount > 0)) return { status: 400, json: { error: 'amount must be a positive number (rupees)' } };
    const pay = o.payments[o.payments.length - 1];
    if (!pay) return { status: 400, json: { error: 'order has no payment' } };
    const n = ++st.seq;
    o.refunds.push({ cf_refund_id: String(8_100_000_000 + n), refund_id: `rf_${n}`, cf_payment_id: pay.cf_payment_id, entity: 'refund', refund_amount: amount, refund_currency: req.body?.currency ?? 'INR', refund_status: req.body?.status ?? 'SUCCESS', refund_type: 'MERCHANT_INITIATED' });
    return { json: o.refunds[o.refunds.length - 1] };
  }),
  admin('deliver', 'POST', async (req) => {
    const b = req.body ?? {};
    if (typeof b.secret !== 'string' || b.secret === '') return { status: 400, json: { error: 'secret is required' } };
    let raw;
    if (typeof b.raw === 'string') raw = Buffer.from(b.raw);
    else {
      let body = b.payload;
      if (body === undefined) {
        const o = st.orders.get(b.orderId);
        if (!o) return { status: 404, json: { error: 'unknown order' } };
        const last = o.payments[o.payments.length - 1];
        const type = b.type ?? 'PAYMENT_SUCCESS_WEBHOOK';
        const rf = type === 'REFUND_STATUS_WEBHOOK' ? (b.cfRefundId ? o.refunds.find((x) => x.cf_refund_id === b.cfRefundId) : o.refunds[o.refunds.length - 1]) : null;
        const term = b.terminal === null ? null : { cf_terminal_id: o.terminal_data.cf_terminal_id, terminal_phone_no: st.terminals.get(o.terminal_data.cf_terminal_id)?.terminal_phone_no ?? null, ...(b.terminal ?? {}) };
        body = rf ? { type, event_time: new Date().toISOString(), data: { refund: { ...rf, order_id: o.order_id } } } : {
          type,
          event_time: new Date().toISOString(),
          data: {
            order: { order_id: o.order_id, order_amount: 'orderAmount' in b ? b.orderAmount : o.order_amount, order_currency: 'INR' }, // `orderAmount` overrides the signed order amount (tests of the A13 amount check)
            payment: { cf_payment_id: b.cfPaymentId ?? last?.cf_payment_id ?? String(7_200_000_000 + ++st.seq), payment_status: b.paymentStatus ?? 'SUCCESS', payment_amount: b.amount ?? last?.payment_amount ?? o.order_amount, payment_currency: 'INR', payment_group: 'upi', payment_utr: last?.utr ?? 'UTR0001' },
            customer_details: { customer_name: 'Payer', customer_phone: '9999999999', customer_email: 'payer@example.com' },
            payment_gateway_details: { gateway_name: 'CASHFREE' },
            ...(term ? { terminal_details: term } : {}),
          },
        };
      }
      raw = Buffer.from(JSON.stringify(body));
    }
    let ts = b.timestamp === undefined ? String(Date.now()) : String(b.timestamp);
    let sig = hmac(b.secret, typeof b.signedOver === 'string' ? b.signedOver : ts + raw.toString('utf8'), 'base64');
    if (b.tamper === 'signature') sig = flipSignature(sig);
    if (b.tamper === 'body') raw = flipBodyByte(raw);
    if (b.tamper === 'timestamp') ts = String(Number(ts) + 1);
    return respond(b, raw, { 'content-type': 'application/json', 'x-webhook-signature': sig, 'x-webhook-timestamp': ts });
  }),
  admin('rate-limit', 'POST', (req) => {
    const b = req.body ?? {};
    if (typeof b.pathIncludes !== 'string' || !Number.isInteger(b.times) || b.times <= 0) return { status: 400, json: { error: 'needs {pathIncludes, times, retry}' } };
    st.limits.push({ pathIncludes: b.pathIncludes, times: b.times, retry: b.retry ?? 5 });
    return { status: 204 };
  }),
  admin('forget-idempotency', 'POST', () => ((st.idem = new Map()), { status: 204 })),
  admin('lookup-mode', 'POST', (req) => {
    if (req.body?.mode !== 'normal' && req.body?.mode !== 'qrcodes-only') return { status: 400, json: { error: "mode is 'normal' or 'qrcodes-only'" } };
    st.mode = req.body.mode;
    return { status: 204 };
  }),
  admin('state', 'GET', () => ({ json: { terminals: [...st.terminals.values()], orders: [...st.orders.values()].map(({ qr: _q, ...o }) => o) } })),
  admin('state', 'DELETE', () => ((st = fresh()), { status: 204 })),
);

export default routes;
