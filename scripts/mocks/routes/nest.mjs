// Mock Nest messaging vendor (CE-I3; SMS / WhatsApp / email). No real vendor call.
//   POST /nest/v1/messages  Bearer; {channel: sms|whatsapp|email, to, body? | template?, vars?}
//                           → 202 {id: NST-00001…, status: 'queued'}; the same Idempotency-Key → 200 with the same message
//   GET  /nest/v1/messages/:id → {id, channel, status: delivered|failed, error_code?}; recipients ending 0000000 fail
//                           with invalid_number (+919000000000 style), everything else is delivered
//   GET  /nest/_admin/messages  → recorded messages (never the credential)
//   POST /nest/_admin/reset
const state = { seq: 0, messages: new Map(), keys: new Map() };
const reset = () => {
  state.seq = 0;
  state.messages = new Map();
  state.keys = new Map();
};

const PHONE = /^\+[1-9]\d{7,14}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const bearer = (req) => /^Bearer\s+\S+$/.test(req.headers.authorization ?? '');
const unauthorized = { status: 401, json: { error: 'unauthorized' } };
const view = (m) => ({ id: m.id, channel: m.channel, status: m.status, ...(m.error_code ? { error_code: m.error_code } : {}) });

const routes = [
  {
    method: 'POST',
    path: '/nest/v1/messages',
    handle(req) {
      if (!bearer(req)) return unauthorized;
      const { channel, to, body, template, vars } = req.body ?? {};
      if (!['sms', 'whatsapp', 'email'].includes(channel)) return { status: 400, json: { error: 'channel must be sms, whatsapp or email' } };
      if (typeof to !== 'string' || !(channel === 'email' ? EMAIL : PHONE).test(to)) return { status: 400, json: { error: 'invalid recipient' } };
      if ((typeof body !== 'string' || !body) && (typeof template !== 'string' || !template)) return { status: 400, json: { error: 'body or template is required' } };
      const key = req.headers['idempotency-key'];
      if (key && state.keys.has(key)) return { status: 200, json: { id: state.keys.get(key), status: 'queued', replayed: true } };
      const id = `NST-${String(++state.seq).padStart(5, '0')}`;
      const fails = channel !== 'email' && to.endsWith('0000000');
      const m = { id, channel, to, body: body ?? null, template: template ?? null, vars: vars ?? null, status: fails ? 'failed' : 'delivered', error_code: fails ? 'invalid_number' : undefined };
      state.messages.set(id, m);
      if (key) state.keys.set(key, id);
      return { status: 202, json: { id, status: 'queued' } };
    },
  },
  {
    method: 'GET',
    path: '/nest/v1/messages/:id',
    handle(req) {
      if (!bearer(req)) return unauthorized;
      const m = state.messages.get(req.params.id);
      return m ? { json: view(m) } : { status: 404, json: { error: 'not found' } };
    },
  },
  { method: 'GET', path: '/nest/_admin/messages', handle: () => ({ json: { items: [...state.messages.values()].map(({ id, channel, to, body, template, vars, status }) => ({ id, channel, to, body, template, vars, status })) } }) },
  { method: 'POST', path: '/nest/_admin/reset', handle: () => (reset(), { json: { ok: true } }) },
];

// credentials never appear in the /__mock/requests log
export default routes.map((r) => ({ ...r, redact: true }));
