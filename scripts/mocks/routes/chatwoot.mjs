// Mock Chatwoot Application API (CE-I3; full two-way). Account 1, auth: `api_access_token` header (any non-empty value).
//   Contacts       POST  …/contacts {name, phone_number?, email?, identifier?}   (a duplicate identifier → 422)
//                  GET   …/contacts/search?q=  (matches name, phone, email, identifier) · GET …/contacts/:id
//   Conversations  POST  …/conversations {contact_id, inbox_id}   · GET …/conversations/:id
//                  GET   …/conversations?assignee_type=assigned|unassigned|all&status=open|resolved  → {data: {meta, payload}}
//   Messages       GET   …/conversations/:id/messages → {payload}   · POST same {content, message_type?: outgoing|incoming, private?}
//   Agents         GET   …/agents → [{id, name, email}]   · POST …/conversations/:id/assignments {assignee_id} → the agent
//   Webhooks       POST  …/webhooks {url, secret?, subscriptions?} · GET …/webhooks (the secret is write-only, never returned)
//   Delivery       message_created (every message, outgoing too) and conversation_updated (assignment) are POSTed to each
//                  registered webhook with X-Chatwoot-Timestamp and X-Chatwoot-Signature = sha256=HMAC(secret, `${ts}.${body}`).
//   Test control   POST /chatwoot/_admin/incoming {conversation_id, content}  (a contact writes in) · POST /chatwoot/_admin/reset
import { createHmac } from 'node:crypto';

const AGENTS = [
  { id: 1, name: 'Asha Rao', email: 'asha@example.test' },
  { id: 2, name: 'Vikram Shah', email: 'vikram@example.test' },
  { id: 3, name: 'Meera Nair', email: 'meera@example.test' },
];
const state = {};
const reset = () => {
  Object.assign(state, { contacts: new Map(), conversations: new Map(), messages: new Map(), webhooks: [], seq: { contact: 0, conv: 0, msg: 0, hook: 0 } });
};
reset();

const A = '/chatwoot/api/v1/accounts/:account';
const authed = (req) => Boolean(req.headers.api_access_token);
const guard = (fn) => (req) => (authed(req) ? fn(req) : { status: 401, json: { error: 'You need to sign in before continuing.' } });
const unprocessable = (message) => ({ status: 422, json: { message } });
const notFound = { status: 404, json: { error: 'Resource could not be found' } };

const agentOf = (id) => AGENTS.find((a) => a.id === id) ?? null;
const convView = (c) => ({ id: c.id, inbox_id: c.inbox_id, status: c.status, contact_id: c.contact_id, meta: { sender: state.contacts.get(c.contact_id), assignee: agentOf(c.assignee_id) }, last_activity_at: c.last_activity_at });

function fire(event, body) {
  for (const hook of state.webhooks) {
    if (hook.subscriptions && !hook.subscriptions.includes(event)) continue;
    const raw = JSON.stringify({ event, ...body });
    const ts = String(Math.floor(Date.now() / 1000));
    const headers = { 'content-type': 'application/json', 'x-chatwoot-timestamp': ts };
    if (hook.secret) headers['x-chatwoot-signature'] = `sha256=${createHmac('sha256', hook.secret).update(`${ts}.${raw}`).digest('hex')}`;
    fetch(hook.url, { method: 'POST', headers, body: raw, signal: AbortSignal.timeout(5000) }).catch(() => {});
  }
}

function addMessage(conv, { content, message_type, private: isPrivate }) {
  const msg = { id: ++state.seq.msg, conversation_id: conv.id, content, message_type, private: Boolean(isPrivate), created_at: Math.floor(Date.now() / 1000) };
  state.messages.get(conv.id).push(msg);
  conv.last_activity_at = msg.created_at;
  fire('message_created', { ...msg, conversation: convView(conv), sender: message_type === 'incoming' ? state.contacts.get(conv.contact_id) : null });
  return msg;
}

const routes = [
  {
    method: 'POST',
    path: `${A}/contacts`,
    handle: guard((req) => {
      const { name, phone_number, email, identifier } = req.body ?? {};
      if (typeof name !== 'string' || !name) return unprocessable('name is required');
      if (identifier && [...state.contacts.values()].some((c) => c.identifier === identifier)) return unprocessable('Identifier has already been taken');
      const c = { id: ++state.seq.contact, name, phone_number: phone_number ?? null, email: email ?? null, identifier: identifier ?? null };
      state.contacts.set(c.id, c);
      return { json: c };
    }),
  },
  {
    method: 'GET',
    path: `${A}/contacts/search`,
    handle: guard((req) => {
      const q = (req.query.get('q') ?? '').toLowerCase();
      const payload = [...state.contacts.values()].filter((c) => q && [c.name, c.phone_number, c.email, c.identifier].some((v) => v && v.toLowerCase().includes(q)));
      return { json: { payload, meta: { count: payload.length } } };
    }),
  },
  { method: 'GET', path: `${A}/contacts/:id`, handle: guard((req) => (state.contacts.has(Number(req.params.id)) ? { json: state.contacts.get(Number(req.params.id)) } : notFound)) },
  {
    method: 'POST',
    path: `${A}/conversations`,
    handle: guard((req) => {
      const { contact_id, inbox_id } = req.body ?? {};
      if (!state.contacts.has(Number(contact_id))) return unprocessable('contact not found');
      const c = { id: ++state.seq.conv, inbox_id: inbox_id ?? 1, status: 'open', contact_id: Number(contact_id), assignee_id: null, last_activity_at: Math.floor(Date.now() / 1000) };
      state.conversations.set(c.id, c);
      state.messages.set(c.id, []);
      return { json: convView(c) };
    }),
  },
  {
    method: 'GET',
    path: `${A}/conversations`,
    handle: guard((req) => {
      const type = req.query.get('assignee_type') ?? 'all';
      const status = req.query.get('status');
      let list = [...state.conversations.values()];
      if (type === 'assigned') list = list.filter((c) => c.assignee_id !== null);
      if (type === 'unassigned') list = list.filter((c) => c.assignee_id === null);
      if (status && status !== 'all') list = list.filter((c) => c.status === status);
      list.sort((a, b) => b.last_activity_at - a.last_activity_at || b.id - a.id);
      return { json: { data: { meta: { all_count: list.length }, payload: list.map(convView) } } };
    }),
  },
  { method: 'GET', path: `${A}/conversations/:id`, handle: guard((req) => (state.conversations.has(Number(req.params.id)) ? { json: convView(state.conversations.get(Number(req.params.id))) } : notFound)) },
  { method: 'GET', path: `${A}/conversations/:id/messages`, handle: guard((req) => (state.messages.has(Number(req.params.id)) ? { json: { payload: state.messages.get(Number(req.params.id)) } } : notFound)) },
  {
    method: 'POST',
    path: `${A}/conversations/:id/messages`,
    handle: guard((req) => {
      const conv = state.conversations.get(Number(req.params.id));
      if (!conv) return notFound;
      const { content, message_type = 'outgoing', private: isPrivate } = req.body ?? {};
      if (typeof content !== 'string' || !content) return unprocessable('content is required');
      if (!['outgoing', 'incoming'].includes(message_type)) return unprocessable('message_type must be outgoing or incoming');
      return { json: addMessage(conv, { content, message_type, private: isPrivate }) };
    }),
  },
  { method: 'GET', path: `${A}/agents`, handle: guard(() => ({ json: AGENTS })) },
  {
    method: 'POST',
    path: `${A}/conversations/:id/assignments`,
    handle: guard((req) => {
      const conv = state.conversations.get(Number(req.params.id));
      const agent = agentOf(Number(req.body?.assignee_id));
      if (!conv || !agent) return notFound;
      conv.assignee_id = agent.id;
      fire('conversation_updated', convView(conv));
      return { json: agent };
    }),
  },
  {
    method: 'POST',
    path: `${A}/webhooks`,
    handle: guard((req) => {
      const { url, secret, subscriptions } = req.body ?? {};
      if (typeof url !== 'string' || !/^https?:\/\//.test(url)) return unprocessable('url is required');
      const hook = { id: ++state.seq.hook, url, secret: secret ?? null, subscriptions: Array.isArray(subscriptions) ? subscriptions : null };
      state.webhooks.push(hook);
      return { json: { id: hook.id, url, subscriptions: hook.subscriptions } };
    }),
  },
  { method: 'GET', path: `${A}/webhooks`, handle: guard(() => ({ json: state.webhooks.map(({ id, url, subscriptions }) => ({ id, url, subscriptions })) })) },
  {
    method: 'POST',
    path: '/chatwoot/_admin/incoming',
    handle(req) {
      const conv = state.conversations.get(Number(req.body?.conversation_id));
      if (!conv || typeof req.body?.content !== 'string') return { status: 400, json: { error: 'conversation_id and content required' } };
      return { json: addMessage(conv, { content: req.body.content, message_type: 'incoming' }) };
    },
  },
  { method: 'POST', path: '/chatwoot/_admin/reset', handle: () => (reset(), { json: { ok: true } }) },
];

// credentials never appear in the /__mock/requests log
export default routes.map((r) => ({ ...r, redact: true }));
