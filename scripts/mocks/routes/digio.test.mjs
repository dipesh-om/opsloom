// Digio mock routes (CE-I3; e-sign). Run by `npm run test:scripts`.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { startMockServer } from '../server.mjs';

describe('[testing] digio mock', () => {
  let server;
  const call = (path, init = {}) => fetch(`${server.url}${path}`, init);
  const auth = { authorization: `Basic ${Buffer.from('client:secret').toString('base64')}` };
  const post = (path, body, headers = auth) => call(path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body ?? {}) });
  const create = (extra = {}) => post('/digio/v2/client/document/uploadpdf', { signers: [{ identifier: 'a@example.com', name: 'A' }], file_name: 'agreement.pdf', file_data: 'JVBERi0=', ...extra });

  before(async () => {
    server = await startMockServer({ port: 0, enabled: true });
  });
  after(async () => {
    await server?.close();
  });
  beforeEach(async () => {
    await post('/digio/_admin/reset', {}, {});
  });

  test('needs Basic credentials', async () => {
    assert.equal((await post('/digio/v2/client/document/uploadpdf', {}, {})).status, 401);
  });

  test('creates a signing request, validates input', async () => {
    const res = await create();
    assert.equal(res.status, 200);
    const doc = await res.json();
    assert.match(doc.id, /^DID\d{6}$/);
    assert.equal(doc.agreement_status, 'requested');
    assert.equal(doc.signing_parties[0].status, 'requested');
    assert.equal((await create({ signers: [] })).status, 400);
    assert.equal((await create({ file_data: undefined })).status, 400);
  });

  test('status moves requested → completed by admin sign; failure path; download', async () => {
    const doc = await (await create()).json();
    assert.equal((await (await call(`/digio/v2/client/document/${doc.id}`, { headers: auth })).json()).agreement_status, 'requested');
    assert.equal((await call(`/digio/v2/client/document/download?document_id=${doc.id}`, { headers: auth })).status, 409, 'not signed yet');
    assert.equal((await post(`/digio/_admin/sign/${doc.id}`, {}, {})).status, 200);
    const done = await (await call(`/digio/v2/client/document/${doc.id}`, { headers: auth })).json();
    assert.equal(done.agreement_status, 'completed');
    const dl = await call(`/digio/v2/client/document/download?document_id=${doc.id}`, { headers: auth });
    assert.equal(dl.status, 200);
    assert.equal((await dl.json()).file_data, 'JVBERi0=');
    assert.equal(done.file_data, undefined, 'status never carries the file');
    assert.equal(doc.file_data, undefined);
    assert.equal((await post(`/digio/_admin/reject/${doc.id}`, {}, {})).status, 409, 'a completed document stays completed');
    const other = await (await create()).json();
    await post(`/digio/_admin/reject/${other.id}`, {}, {});
    assert.equal((await (await call(`/digio/v2/client/document/${other.id}`, { headers: auth })).json()).agreement_status, 'rejected');
    assert.equal((await call('/digio/v2/client/document/DID999999', { headers: auth })).status, 404);
  });

  test('credentials are not in the request log', async () => {
    await create();
    assert.ok(!JSON.stringify(await (await call('/__mock/requests')).json()).includes(auth.authorization));
  });
});
