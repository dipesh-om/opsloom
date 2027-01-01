// Mock Razorpay payment links (Track H Task 5; 02-interfaces §13.8). In-memory; Basic auth is required (any `rzp_...` key id
// with a non-empty secret). Faults and the request log come from /__mock/faults and /__mock/requests.
//   POST /razorpay/v1/payment_links/                create (paise, INR; reference_id unique: a repeat is the documented 400 on `reference_id`)
//   GET  /razorpay/v1/payment_links/?reference_id=  list {payment_links: []} (filtered by reference_id when given)
//   GET  /razorpay/v1/payment_links/:id             one link, with payments[] once paid
//   POST /razorpay/v1/payment_links/:id/cancel      created / partially_paid -> cancelled; otherwise 400
//   POST /razorpay/v1/payment_links/:id/notify_by/:medium   sms | email -> {success: true}
//   POST /razorpay/v1/payments/qr_codes             create a single-use fixed-amount UPI QR (CE-L5e; UNVERIFIED shape, NO unique reference: a repeat makes a second QR)
//   GET  /razorpay/v1/payments/qr_codes?from=&to=&count=&skip=   list newest first (no filter by notes, as the provider)
//   GET  /razorpay/v1/payments/qr_codes/:id         one QR; /payments lists its captured payments; POST /close closes an active one
//   POST /__mock/razorpay/qr-pay/:id {amount, authorizeOnly?, closeReason?, closeBy?} a payment to a QR (single use: it closes with close_reason `paid` once the amount is in); /qr-expire/:id
//   GET  /razorpay/v1/payments/:id/refunds           the refunds of a payment
//   POST /__mock/razorpay/new-refund-status {status}, /__mock/razorpay/refunds/:id/status {status}: pending / processed / failed
//   POST /__mock/razorpay/lose-refund-answers {times}: the next refund POSTs are applied but answer 500
//   GET  /razorpay/v1/payments/:id                  one captured payment of a link (id, amount, currency, status, amount_refunded)
//   POST /razorpay/v1/payments/:id/refund           {amount, receipt, notes}: a (partial) refund; X-Refund-Idempotency repeats answer the first refund
//   POST /__mock/razorpay/pay/:id {amount}          simulate a payment (paise); paid, or partially_paid when the link accepts partials
//   POST /__mock/razorpay/expire/:id               mark an unpaid link expired
//   GET  /__mock/razorpay/links                     every link (to count what really exists)
//   DELETE /__mock/razorpay/links                   drop all links
//   POST /__mock/razorpay/deliver {secret, event, linkId | referenceId, ...}   a signed payment_link.* webhook (see lib/webhook-delivery.mjs)
//        hex HMAC-SHA256 of the raw body in X-Razorpay-Signature; X-Razorpay-Event-Id is outside the signature (A10)
import { randomBytes } from 'node:crypto';
import { flipBodyByte, flipSignature, hmac, respond } from '../lib/webhook-delivery.mjs';

const MIN_AMOUNT = 100;
const MIN_EXPIRY_S = 15 * 60;
const MAX_EXPIRY_S = 183 * 24 * 3600; // ~6 months

/** @type {Map<string, any>} */
let links = new Map();
/** QR codes by id (CE-L5e) @type {Map<string, any>} */
let qrs = new Map();
/** refunds by id, and by X-Refund-Idempotency (a repeat answers the first refund) @type {Map<string, any>} */
let refunds = new Map();
let refundKeys = new Map();
/** refund POSTs whose refund is applied but whose answer is lost (a 500), set by POST /__mock/razorpay/lose-refund-answers */
let lostAnswers = 0;
/** the status new refunds are created in, set by POST /__mock/razorpay/new-refund-status */
let newRefundStatus = 'processed';

const findPayment = (id) => {
  for (const l of links.values()) for (const p of l.payments) if (p.payment_id === id) return p;
  for (const q of qrs.values()) for (const p of q.payments) if (p.payment_id === id) return p;
  return null;
};
const paymentView = (p) => ({ id: p.payment_id, entity: 'payment', amount: p.amount, currency: 'INR', status: p.status, method: p.method, amount_refunded: p.amount_refunded ?? 0, refund_status: (p.amount_refunded ?? 0) === 0 ? null : p.amount_refunded >= p.amount ? 'full' : 'partial', created_at: p.created_at });

const err = (status, description, field) => ({
  status,
  json: { error: { code: 'BAD_REQUEST_ERROR', description, source: 'business', step: 'payment_initiation', reason: 'input_validation_failed', metadata: {}, ...(field ? { field } : {}) } },
});
const authFail = () => ({ status: 401, json: { error: { code: 'BAD_REQUEST_ERROR', description: 'Authentication failed', source: 'NA', step: 'NA', reason: 'NA', metadata: {} } } });

function authorized(req) {
  const h = req.headers.authorization ?? '';
  if (!h.startsWith('Basic ')) return false;
  const [id, secret] = Buffer.from(h.slice(6), 'base64').toString('utf8').split(/:(.*)/s);
  return typeof id === 'string' && id.startsWith('rzp_') && typeof secret === 'string' && secret.length > 0;
}

const view = (l) => ({ ...l, payments: l.payments.length ? l.payments : null });
const nowS = () => Math.floor(Date.now() / 1000);

function expire(l) {
  if (l.status === 'created' || l.status === 'partially_paid') if (l.expire_by && l.expire_by <= nowS()) l.status = 'expired';
}

const guarded = (fn) => (req) => (authorized(req) ? fn(req) : authFail());

function create(req) {
  const b = req.body;
  if (!b || typeof b !== 'object') return err(400, 'The request body is invalid');
  if (!Number.isInteger(b.amount) || b.amount < MIN_AMOUNT) return err(400, 'Amount must be at least 100 paise', 'amount');
  if (b.currency !== 'INR') return err(400, 'The currency is not supported', 'currency');
  if (typeof b.reference_id !== 'string' || b.reference_id.length === 0 || b.reference_id.length > 40) return err(400, 'reference_id is invalid', 'reference_id');
  if (typeof b.description === 'string' && b.description.length > 2048) return err(400, 'description is too long', 'description');
  // expire_by is validated BEFORE the duplicate check (the order a real provider may use), with no slack on either bound
  if (b.expire_by !== undefined) {
    if (!Number.isInteger(b.expire_by) || b.expire_by < nowS() + MIN_EXPIRY_S || b.expire_by > nowS() + MAX_EXPIRY_S) return err(400, 'expire_by must be at least 15 minutes and at most 6 months from now', 'expire_by');
  }
  for (const l of links.values()) if (l.reference_id === b.reference_id) return err(400, 'Payment link already attempted with this reference_id', 'reference_id');
  if (b.accept_partial) {
    if (!Number.isInteger(b.first_min_partial_amount) || b.first_min_partial_amount < MIN_AMOUNT || b.first_min_partial_amount >= b.amount) return err(400, 'first_min_partial_amount is invalid', 'first_min_partial_amount');
  } else if (b.first_min_partial_amount !== undefined) {
    return err(400, 'first_min_partial_amount needs accept_partial', 'first_min_partial_amount');
  }
  const id = `plink_${randomBytes(7).toString('hex')}`;
  const link = {
    id,
    amount: b.amount,
    currency: 'INR',
    accept_partial: b.accept_partial === true,
    first_min_partial_amount: b.accept_partial ? b.first_min_partial_amount : 0,
    amount_paid: 0,
    reference_id: b.reference_id,
    description: b.description ?? '',
    customer: b.customer ?? {},
    notify: { sms: b.notify?.sms === true, email: b.notify?.email === true },
    reminder_enable: b.reminder_enable === true,
    expire_by: b.expire_by ?? 0,
    expired_at: 0,
    callback_url: b.callback_url ?? '',
    callback_method: b.callback_url ? (b.callback_method ?? 'get') : '',
    short_url: `https://rzp.io/i/${id.slice(6)}`,
    status: 'created',
    created_at: nowS(),
    payments: [],
  };
  links.set(id, link);
  return { json: view(link) };
}

// ---- QR codes (CE-L5e). UNVERIFIED against the provider; the shape is the one the design doc assumes.
const MIN_QR_CLOSE_S = 2 * 60;
const MAX_QR_CLOSE_S = 183 * 24 * 3600;
let omitQrAmount = false;
let omitQrAmountInLists = false; // lists leave it out too // the create answer leaves payment_amount out (the docs sample has it, but do not promise it)
const qrView = (q) => {
  const { payments, ...rest } = q;
  return { ...rest, entity: 'qr_code', payments_count_received: payments.length, payments_amount_received: payments.reduce((a, p) => a + p.amount, 0) };
};
function qrExpire(q) {
  if (q.status === 'active' && q.close_by && q.close_by <= nowS()) Object.assign(q, { status: 'closed', closed_at: nowS(), close_reason: null }); // Razorpay documents no reason for an expiry
}
function createQr(req) {
  const b = req.body;
  if (!b || typeof b !== 'object') return err(400, 'The request body is invalid');
  if (b.type !== 'upi_qr') return err(400, 'type must be upi_qr', 'type');
  if (b.usage !== 'single_use') return err(400, 'usage must be single_use', 'usage');
  if (b.fixed_amount !== true) return err(400, 'fixed_amount must be true for a single-use QR', 'fixed_amount');
  if (!Number.isInteger(b.payment_amount) || b.payment_amount < MIN_AMOUNT) return err(400, 'payment_amount must be at least 100 paise', 'payment_amount');
  if (typeof b.name !== 'string' || b.name.length === 0 || b.name.length > 80) return err(400, 'name is invalid', 'name');
  if (typeof b.description === 'string' && b.description.length > 255) return err(400, 'description is too long', 'description');
  if (b.close_by !== undefined && (!Number.isInteger(b.close_by) || b.close_by < nowS() + MIN_QR_CLOSE_S || b.close_by > nowS() + MAX_QR_CLOSE_S)) return err(400, 'close_by must be at least 2 minutes and at most 6 months from now', 'close_by');
  const id = `qr_${randomBytes(7).toString('hex')}`;
  const q = {
    id, type: 'upi_qr', name: b.name, usage: 'single_use', fixed_amount: true, payment_amount: b.payment_amount, description: b.description ?? '',
    notes: b.notes && typeof b.notes === 'object' ? b.notes : {}, image_url: `https://rzp.io/qr/${id.slice(3)}.png`, status: 'active', close_by: b.close_by ?? 0, closed_at: null, close_reason: null,
    created_at: nowS(), payments: [],
  };
  qrs.set(id, q);
  if (omitQrAmount) {
    const { payment_amount: _omitted, ...rest } = qrView(q);
    return { json: rest };
  }
  return { json: qrView(q) };
}
const qrRoutes = [
  { method: 'POST', path: '/razorpay/v1/payments/qr_codes', handle: guarded(createQr) },
  {
    method: 'GET',
    path: '/razorpay/v1/payments/qr_codes',
    handle: guarded((req) => {
      const from = Number(req.query.get('from') ?? 0);
      const to = Number(req.query.get('to') ?? Number.MAX_SAFE_INTEGER);
      const count = Math.min(Number(req.query.get('count') ?? 10), 100);
      const skip = Number(req.query.get('skip') ?? 0);
      const all = [...qrs.values()].filter((q) => q.created_at >= from && q.created_at <= to).reverse().sort((a, b) => b.created_at - a.created_at);
      for (const q of all) qrExpire(q);
      const items = all.slice(skip, skip + count).map(qrView).map(({ payment_amount: a, ...r }) => (omitQrAmountInLists === 'null' ? { ...r, payment_amount: null } : omitQrAmountInLists ? r : { payment_amount: a, ...r }));
      return { json: { entity: 'collection', count: items.length, items } };
    }),
  },
  {
    method: 'GET',
    path: '/razorpay/v1/payments/qr_codes/:id',
    handle: guarded((req) => {
      const q = qrs.get(req.params.id);
      if (!q) return err(400, 'The id provided does not exist');
      qrExpire(q);
      return { json: qrView(q) };
    }),
  },
  {
    method: 'GET',
    path: '/razorpay/v1/payments/qr_codes/:id/payments',
    handle: guarded((req) => {
      const q = qrs.get(req.params.id);
      if (!q) return err(400, 'The id provided does not exist');
      const items = q.payments.map(paymentView);
      return { json: { entity: 'collection', count: items.length, items } };
    }),
  },
  {
    method: 'POST',
    path: '/razorpay/v1/payments/qr_codes/:id/close',
    handle: guarded((req) => {
      const q = qrs.get(req.params.id);
      if (!q) return err(400, 'The id provided does not exist');
      qrExpire(q);
      if (q.status !== 'active') return err(400, 'The QR code is already closed');
      Object.assign(q, { status: 'closed', closed_at: nowS(), close_reason: 'on_demand' });
      return { json: qrView(q) };
    }),
  },
  {
    method: 'POST',
    path: '/__mock/razorpay/qr-pay/:id',
    handle(req) {
      const q = qrs.get(req.params.id);
      const amount = req.body?.amount;
      if (!q) return { status: 404, json: { error: 'unknown qr' } };
      qrExpire(q);
      if (q.status !== 'active') return { status: 400, json: { error: `qr is ${q.status}` } };
      if (amount !== q.payment_amount) return { status: 400, json: { error: 'a fixed-amount QR takes exactly its amount' } };
      q.payments.push({ payment_id: `pay_${randomBytes(7).toString('hex')}`, amount, status: req.body?.authorizeOnly === true ? 'authorized' : 'captured', method: 'upi', created_at: nowS() });
      const b = req.body ?? {};
      Object.assign(q, { status: 'closed', closed_at: nowS(), close_reason: 'closeReason' in b ? b.closeReason : 'paid', ...(Number.isInteger(b.closeBy) ? { close_by: b.closeBy } : {}) });
      return { json: qrView(q) };
    },
  },
  {
    method: 'POST',
    path: '/__mock/razorpay/qr-expire/:id',
    // body {reason?, keepCloseBy?}: close with a reason of the caller's choosing and leave close_by in the future (a close we cannot name)
    handle(req) {
      const q = qrs.get(req.params.id);
      if (!q) return { status: 404, json: { error: 'unknown qr' } };
      const keep = req.body?.keepCloseBy === true;
      if (q.status === 'active') Object.assign(q, { status: 'closed', closed_at: nowS(), close_by: keep ? q.close_by : Math.min(q.close_by || Infinity, nowS()), close_reason: req.body?.reason ?? null });
      return { json: qrView(q) };
    },
  },
  {
    method: 'POST',
    path: '/__mock/razorpay/qr-deliver',
    // a signed qr_code.* webhook: {secret, qrId, event?, paymentId?, qrOver?, tamper?}; the body is the QR as it is NOW (the platform never trusts its money)
    async handle(req) {
      const b = req.body ?? {};
      if (typeof b.secret !== 'string' || b.secret === '') return { status: 400, json: { error: 'secret is required' } };
      const q = qrs.get(b.qrId);
      if (!q) return { status: 404, json: { error: 'unknown qr' } };
      const last = q.payments[q.payments.length - 1];
      const body = {
        entity: 'event',
        account_id: 'acc_mock',
        event: b.event ?? 'qr_code.credited',
        contains: ['qr_code', 'payment'],
        payload: {
          qr_code: { entity: { ...qrView(q), ...(b.qrOver ?? {}) } },
          payment: { entity: { id: b.paymentId ?? last?.payment_id ?? `pay_${randomBytes(7).toString('hex')}`, amount: last?.amount ?? q.payment_amount, status: 'captured', method: 'upi', vpa: 'payer@okbank' } },
        },
        created_at: nowS(),
      };
      let raw = Buffer.from(JSON.stringify(body));
      let sig = hmac(b.secret, raw, 'hex');
      if (b.tamper === 'signature') sig = flipSignature(sig);
      if (b.tamper === 'body') raw = flipBodyByte(raw);
      return respond(b, raw, { 'content-type': 'application/json', 'x-razorpay-signature': sig, 'x-razorpay-event-id': b.eventId ?? `evt_${randomBytes(7).toString('hex')}` });
    },
  },
  {
    // {count, createdAt?}: bulk foreign QRs (any notes) made at a chosen time, to test a long list
    method: 'POST',
    path: '/__mock/razorpay/qr-seed',
    handle(req) {
      const n = Math.min(Number(req.body?.count ?? 0), 20000);
      const at = Number.isInteger(req.body?.createdAt) ? req.body.createdAt : nowS();
      for (let i = 0; i < n; i++) {
        const id = `qr_${randomBytes(7).toString('hex')}`;
        qrs.set(id, { id, type: 'upi_qr', name: 'seed', usage: 'single_use', fixed_amount: true, payment_amount: 100, description: '', notes: {}, image_url: `https://rzp.io/qr/${id.slice(3)}.png`, status: 'active', close_by: 0, closed_at: null, close_reason: null, created_at: at, payments: [] });
      }
      return { json: { seeded: n } };
    },
  },
  {
    // {id, close_by}: move a QR's close_by (to test time rules)
    method: 'POST',
    path: '/__mock/razorpay/qr-set',
    handle(req) {
      const q = qrs.get(req.body?.id);
      if (!q) return { status: 404, json: { error: 'unknown qr' } };
      if (Number.isInteger(req.body.close_by)) q.close_by = req.body.close_by;
      return { json: qrView(q) };
    },
  },
  {
    method: 'POST',
    path: '/__mock/razorpay/qr-omit-amount',
    handle(req) {
      omitQrAmount = req.body?.on === true;
      omitQrAmountInLists = req.body?.on === true && (req.body?.lists === 'null' ? 'null' : req.body?.lists === true);
      return { json: { omitQrAmount, omitQrAmountInLists } };
    },
  },
  { method: 'GET', path: '/__mock/razorpay/qr-codes', handle: () => ({ json: { qrCodes: [...qrs.values()].map(qrView) } }) },
];

export default [
  ...qrRoutes,
  { method: 'POST', path: '/razorpay/v1/payment_links/', handle: guarded(create) },
  { method: 'POST', path: '/razorpay/v1/payment_links', handle: guarded(create) },
  ...['/razorpay/v1/payment_links/', '/razorpay/v1/payment_links'].map((path) => ({
    method: 'GET',
    path,
    handle: guarded((req) => {
      const ref = req.query.get('reference_id');
      const out = [...links.values()].filter((l) => ref === null || l.reference_id === ref);
      for (const l of out) expire(l);
      return { json: { payment_links: out.map(view) } };
    }),
  })),
  {
    method: 'GET',
    path: '/razorpay/v1/payment_links/:id',
    handle: guarded((req) => {
      const l = links.get(req.params.id);
      if (!l) return err(400, 'The id provided does not exist');
      expire(l);
      return { json: view(l) };
    }),
  },
  {
    method: 'POST',
    path: '/razorpay/v1/payment_links/:id/cancel',
    handle: guarded((req) => {
      const l = links.get(req.params.id);
      if (!l) return err(400, 'The id provided does not exist');
      expire(l);
      if (l.status !== 'created' && l.status !== 'partially_paid') return err(400, `Payment link cannot be cancelled in ${l.status} state`);
      l.status = 'cancelled';
      l.cancelled_at = nowS();
      return { json: view(l) };
    }),
  },
  {
    method: 'POST',
    path: '/razorpay/v1/payment_links/:id/notify_by/:medium',
    handle: guarded((req) => {
      const l = links.get(req.params.id);
      if (!l) return err(400, 'The id provided does not exist');
      if (req.params.medium !== 'sms' && req.params.medium !== 'email') return err(400, 'The medium is invalid');
      expire(l);
      if (l.status !== 'created' && l.status !== 'partially_paid') return err(400, `A notification cannot be sent in ${l.status} state`);
      return { json: { success: true } };
    }),
  },
  {
    method: 'GET',
    path: '/razorpay/v1/payments/:id',
    handle: guarded((req) => {
      const p = findPayment(req.params.id);
      return p ? { json: paymentView(p) } : err(400, 'The id provided does not exist');
    }),
  },
  {
    method: 'POST',
    path: '/razorpay/v1/payments/:id/refund',
    handle: guarded((req) => {
      const p = findPayment(req.params.id);
      if (!p) return err(400, 'The id provided does not exist');
      const key = req.headers['x-refund-idempotency'];
      if (typeof key === 'string' && refundKeys.has(`${p.payment_id}:${key}`)) return { json: refundKeys.get(`${p.payment_id}:${key}`) };
      const amount = req.body?.amount;
      if (!Number.isInteger(amount) || amount < 1) return err(400, 'The refund amount is invalid', 'amount');
      if (amount > p.amount - (p.amount_refunded ?? 0)) return err(400, 'The refund amount is greater than the amount available for refund', 'amount');
      p.amount_refunded = (p.amount_refunded ?? 0) + amount;
      const refund = { id: `rfnd_${randomBytes(7).toString('hex')}`, entity: 'refund', payment_id: p.payment_id, amount, currency: 'INR', status: newRefundStatus, receipt: req.body?.receipt ?? null, notes: req.body?.notes ?? {}, speed_requested: 'normal', speed_processed: 'normal', created_at: nowS() };
      refunds.set(refund.id, refund);
      if (typeof key === 'string') refundKeys.set(`${p.payment_id}:${key}`, refund);
      if (lostAnswers > 0) {
        lostAnswers -= 1;
        return err(500, 'The server could not answer');
      }
      return { json: refund };
    }),
  },
  {
    method: 'GET',
    path: '/razorpay/v1/payments/:id/refunds',
    handle: guarded((req) => {
      const p = findPayment(req.params.id);
      if (!p) return err(400, 'The id provided does not exist');
      const items = [...refunds.values()].filter((r) => r.payment_id === p.payment_id);
      return { json: { entity: 'collection', count: items.length, items } };
    }),
  },
  { method: 'POST', path: '/__mock/razorpay/new-refund-status', handle: (req) => ((newRefundStatus = String(req.body?.status ?? 'processed')), { status: 204 }) },
  {
    method: 'POST',
    path: '/__mock/razorpay/refunds/:id/status',
    handle(req) {
      const r = refunds.get(req.params.id);
      if (!r) return { status: 404, json: { error: 'unknown refund' } };
      const was = r.status;
      r.status = String(req.body?.status);
      const p = findPayment(r.payment_id);
      if (p && r.status === 'failed' && was !== 'failed') p.amount_refunded = Math.max(0, (p.amount_refunded ?? 0) - r.amount);
      return { json: r };
    },
  },
  { method: 'POST', path: '/__mock/razorpay/lose-refund-answers', handle: (req) => ((lostAnswers = Number(req.body?.times ?? 1)), { status: 204 }) },
  { method: 'GET', path: '/__mock/razorpay/refunds', handle: () => ({ json: { refunds: [...refunds.values()] } }) },
  {
    method: 'POST',
    path: '/__mock/razorpay/pay/:id',
    handle(req) {
      const l = links.get(req.params.id);
      const amount = req.body?.amount;
      if (!l) return { status: 404, json: { error: 'unknown link' } };
      if (!Number.isInteger(amount) || amount <= 0) return { status: 400, json: { error: 'amount must be a positive integer (paise)' } };
      if (l.status !== 'created' && l.status !== 'partially_paid') return { status: 400, json: { error: `link is ${l.status}` } };
      if (amount < l.amount && !l.accept_partial) return { status: 400, json: { error: 'partial payments are not accepted on this link' } };
      l.payments.push({ payment_id: `pay_${randomBytes(7).toString('hex')}`, amount, status: 'captured', method: 'upi', created_at: nowS() });
      l.amount_paid += amount;
      l.status = l.amount_paid >= l.amount ? 'paid' : 'partially_paid';
      return { json: view(l) };
    },
  },
  {
    method: 'POST',
    path: '/__mock/razorpay/expire/:id',
    handle(req) {
      const l = links.get(req.params.id);
      if (!l) return { status: 404, json: { error: 'unknown link' } };
      if (l.status === 'created' || l.status === 'partially_paid') l.status = 'expired';
      return { json: view(l) };
    },
  },
  {
    method: 'POST',
    path: '/__mock/razorpay/deliver',
    async handle(req) {
      const b = req.body ?? {};
      if (typeof b.secret !== 'string' || b.secret === '') return { status: 400, json: { error: 'secret is required' } };
      let raw;
      if (typeof b.raw === 'string') raw = Buffer.from(b.raw);
      else {
        let body = b.payload;
        if (body === undefined) {
          const l = typeof b.linkId === 'string' ? links.get(b.linkId) : [...links.values()].find((x) => x.reference_id === b.referenceId);
          if (!l) return { status: 404, json: { error: 'unknown link' } };
          const last = l.payments[l.payments.length - 1];
          const entity = { id: l.id, reference_id: l.reference_id, status: b.linkStatus ?? l.status, amount: l.amount, amount_paid: b.amountPaid ?? l.amount_paid, currency: l.currency ?? 'INR', notes: { contact_note: 'x' }, customer: { contact: '+919000000015', email: 'payer@example.com' } };
          body = {
            entity: 'event',
            account_id: 'acc_mock',
            event: b.event ?? 'payment_link.paid',
            contains: ['payment_link', 'payment'],
            payload: {
              payment_link: { entity },
              payment: { entity: { id: b.paymentId ?? last?.payment_id ?? `pay_${randomBytes(7).toString('hex')}`, amount: last?.amount ?? l.amount, status: 'captured', method: 'upi', contact: '+919000000015', email: 'payer@example.com', vpa: 'payer@okbank' } },
            },
            created_at: nowS(),
          };
        }
        raw = Buffer.from(JSON.stringify(body));
      }
      let sig = hmac(b.secret, typeof b.signedOver === 'string' ? Buffer.from(b.signedOver) : raw, 'hex');
      if (b.tamper === 'signature') sig = flipSignature(sig);
      if (b.tamper === 'body') raw = flipBodyByte(raw);
      return respond(b, raw, { 'content-type': 'application/json', 'x-razorpay-signature': sig, 'x-razorpay-event-id': b.eventId ?? `evt_${randomBytes(7).toString('hex')}` });
    },
  },
  { method: 'GET', path: '/__mock/razorpay/links', handle: () => ({ json: { links: [...links.values()].map(view) } }) },
  { method: 'DELETE', path: '/__mock/razorpay/links', handle: () => ((links = new Map()), (qrs = new Map()), (omitQrAmount = false), (omitQrAmountInLists = false), (refunds = new Map()), (refundKeys = new Map()), (lostAnswers = 0), (newRefundStatus = 'processed'), { status: 204 }) },
];
