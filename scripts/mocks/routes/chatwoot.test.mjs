// Chatwoot mock routes (CE-I3; full two-way). Run by `npm run test:scripts`.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { after, before, beforeEach, describe, test } from 'node:test';
import { startMockServer } from '../server.mjs';

const A = '/chatwoot/api/v1/accounts/1';

describe('[testing] chatwoot mock', () => {
  let server;
  let sink;
  let received;
  const H = { 'content-type': 'application/json', api_access_token: 'cw_test_token' };
  const call = (path, init = {}) => fetch(`${server.url}${path}`, init);
  const post = (path, body, headers = H) => call(path, { method: 'POST', headers, body: JSON.stringify(body ?? {}) });
  const get = (path, headers = H) => call(path, { headers });
  let n = 100;
  const conversation = async () => {
    const c = await (await post(`${A}/contacts`, { name: 'Ravi', phone_number: '+919000000008', identifier: `driver:${++n}` })).json();
    return (await post(`${A}/conversations`, { contact_id: c.id, inbox_id: 1 })).json();
  };

  before(async () => {
    server = await startMockServer({ port: 0, enabled: true });
    received = [];
    sink = createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        received.push({ headers: req.headers, raw, body: JSON.parse(raw) });
        res.end('ok');
      });
    });
    await new Promise((r) => sink.listen(0, '127.0.0.1', r));
  });
  after(async () => {
    await server?.close();
    sink?.close();
  });
  beforeEach(async () => {
    received.length = 0;
    await post('/chatwoot/_admin/reset', {}, {});
  });

  test('needs api_access_token', async () => {
    assert.equal((await get(`${A}/agents`, {})).status, 401);
  });

  test('duplicate identifier is rejected; search by identifier, name, phone and email; fetch by id', async () => {
    const a = await (await post(`${A}/contacts`, { name: 'Ravi', phone_number: '+919000000008', email: 'r@example.com', identifier: 'driver:42' })).json();
    const b = await post(`${A}/contacts`, { name: 'Ravi 2', identifier: 'driver:42' });
    assert.equal(b.status, 422, 'the real API rejects a duplicate identifier');
    const found = await (await get(`${A}/contacts/search?q=driver:42`)).json();
    assert.equal(found.payload[0].id, a.id);
    for (const q of ['ravi', '90000', 'r@example']) assert.equal((await (await get(`${A}/contacts/search?q=${q}`)).json()).payload[0].id, a.id, q);
    assert.equal((await (await get(`${A}/contacts/${a.id}`)).json()).name, 'Ravi');
    assert.equal((await post(`${A}/contacts`, {})).status, 422);
  });

  test('send an outgoing message and read the thread', async () => {
    const conv = await conversation();
    const sent = await post(`${A}/conversations/${conv.id}/messages`, { content: 'On my way', message_type: 'outgoing' });
    assert.equal(sent.status, 200);
    const msgs = await (await get(`${A}/conversations/${conv.id}/messages`)).json();
    assert.deepEqual(msgs.payload.map((m) => [m.message_type, m.content]), [['outgoing', 'On my way']]);
    assert.equal((await post(`${A}/conversations/${conv.id}/messages`, { message_type: 'outgoing' })).status, 422);
    assert.equal((await post(`${A}/conversations/9999/messages`, { content: 'x' })).status, 404);
  });

  test('conversation inbox lists by assignee and status', async () => {
    const one = await conversation();
    await conversation();
    await post(`${A}/conversations/${one.id}/assignments`, { assignee_id: 2 });
    const mine = await (await get(`${A}/conversations?assignee_type=assigned&status=open`)).json();
    assert.deepEqual(mine.data.payload.map((c) => c.id), [one.id]);
    const unassigned = await (await get(`${A}/conversations?assignee_type=unassigned`)).json();
    assert.equal(unassigned.data.payload.length, 1);
    const all = await (await get(`${A}/conversations`)).json();
    assert.equal(all.data.meta.all_count, 2);
  });

  test('agents list; assignment sets the assignee (owner → agent sync)', async () => {
    const agents = await (await get(`${A}/agents`)).json();
    assert.ok(agents.length >= 2);
    const conv = await conversation();
    const res = await post(`${A}/conversations/${conv.id}/assignments`, { assignee_id: agents[0].id });
    assert.equal((await res.json()).id, agents[0].id);
    assert.equal((await (await get(`${A}/conversations/${conv.id}`)).json()).meta.assignee.id, agents[0].id);
    assert.equal((await post(`${A}/conversations/${conv.id}/assignments`, { assignee_id: 9999 })).status, 404);
  });

  test('incoming message fires a signed webhook; assignment fires conversation_updated', async () => {
    await post(`${A}/webhooks`, { url: `http://127.0.0.1:${sink.address().port}/hook`, secret: 'whsec', subscriptions: ['message_created', 'conversation_updated'] });
    const conv = await conversation();
    await post('/chatwoot/_admin/incoming', { conversation_id: conv.id, content: 'Where is my payout?' }, {});
    await post(`${A}/conversations/${conv.id}/assignments`, { assignee_id: 2 });
    // wait until BOTH deliveries (message_created, conversation_updated) have arrived, then stop: a loaded runner stalls, so there is no short window;
    // the 30 s ceiling is only reached when one really never comes, and then the assertions below name the missing event
    const has = (name) => received.some((r) => r.body.event === name);
    for (let i = 0; i < 1500 && !(has('message_created') && has('conversation_updated')); i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(has('message_created'), 'message_created was delivered');
    assert.ok(has('conversation_updated'), 'conversation_updated was delivered');
    const ev = received.find((r) => r.body.event === 'message_created');
    assert.equal(ev.body.message_type, 'incoming');
    assert.equal(ev.body.content, 'Where is my payout?');
    assert.equal(ev.body.conversation.id, conv.id);
    const ts = ev.headers['x-chatwoot-timestamp'];
    const expected = `sha256=${createHmac('sha256', 'whsec').update(`${ts}.${ev.raw}`).digest('hex')}`;
    assert.equal(ev.headers['x-chatwoot-signature'], expected);
    assert.ok(received.some((r) => r.body.event === 'conversation_updated' && r.body.meta?.assignee?.id === 2));
  });

  test('webhook list never returns the secret', async () => {
    await post(`${A}/webhooks`, { url: 'http://127.0.0.1:1/x', secret: 'whsec' });
    const raw = await (await get(`${A}/webhooks`)).text();
    assert.ok(!raw.includes('whsec'));
    assert.ok(!JSON.stringify(await (await get('/__mock/requests')).json()).includes('whsec'), 'not in the request log either');
    assert.ok(!JSON.stringify(await (await get('/__mock/requests')).json()).includes('cw_test_token'));
  });

  test('request log: nested secrets, unmatched vendor paths and cookies are redacted; other routes keep their entry', async () => {
    await post(`${A}/webhooks`, { url: 'http://127.0.0.1:1/x', config: { secret: 'LEAK-NESTED' } });
    await call('/nest/v1/messages/', { method: 'POST', headers: { authorization: 'Bearer LEAK-UNMATCHED', cookie: 'LEAK-COOKIE' } });
    await call('/chatwoot/api/v1/accounts/1/contacts/search?q=x&access_token=LEAK-QUERY', { headers: H });
    await call('/hooks/capture/keep', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer KEEP-ME' }, body: '{}' });
    const log = JSON.stringify(await (await call('/__mock/requests')).json());
    for (const leak of ['LEAK-NESTED', 'LEAK-UNMATCHED', 'LEAK-COOKIE', 'LEAK-QUERY']) assert.ok(!log.includes(leak), leak);
    assert.ok(log.includes('KEEP-ME'), 'a route without redact keeps its full log entry');
  });
});
