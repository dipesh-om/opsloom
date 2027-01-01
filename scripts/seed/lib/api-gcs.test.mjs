import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { uploadSignedFile, isAllowedGcsUpload, gcsErrorSummary } from './api.mjs';

// The prod seed uploads to GCS through a V4 signed POST policy. Only that URL shape, for a listed bucket, may leave the machine.
describe('[testing] seed signed upload to GCS', () => {
  const B = 'example-project-wb-table-files';
  const ENV = { SEED_GCS_BUCKETS: `${B},example-project-wb-inflow-imports` };
  const fields = { key: 'k', policy: 'p', 'x-goog-signature': 's', 'Content-Type': 'text/csv' };
  const signed = (url, f = fields) => ({ url, fields: f, method: 'POST' });
  const okFetch = () => { const calls = []; return { calls, fetchImpl: async (url, init) => { calls.push({ url, init }); return { ok: true, status: 204, text: async () => '' }; } }; };

  test('a listed bucket on https://storage.googleapis.com is allowed (with and without a trailing slash)', async () => {
    for (const url of [`https://storage.googleapis.com/${B}`, `https://storage.googleapis.com/${B}/`, 'https://storage.googleapis.com/example-project-wb-inflow-imports']) {
      const f = okFetch();
      await uploadSignedFile(signed(url), Buffer.from('x'), 'text/csv', 'a.csv', { fetchImpl: f.fetchImpl, env: ENV });
      assert.equal(f.calls.length, 1, url);
    }
  });
  test('refused: unlisted bucket, http, other hosts and lookalikes, userinfo, a port, query, odd paths, a non-GCS response, an unset or empty list', async () => {
    const bad = [
      'https://storage.googleapis.com/other-bucket', `https://storage.googleapis.com/${B}x`, `https://storage.googleapis.com/${B.slice(0, -1)}`, 'https://storage.googleapis.com/', 'https://storage.googleapis.com',
      `http://storage.googleapis.com/${B}`, `ftp://storage.googleapis.com/${B}`,
      `https://storage.googleapis.com.evil.com/${B}`, `https://evil.com/storage.googleapis.com/${B}`, `https://storage.googleapis.com@evil.com/${B}`, `https://user@storage.googleapis.com/${B}`,
      `https://user:pw@storage.googleapis.com/${B}`, `https://evilstorage.googleapis.com/${B}`, `https://xstorage.googleapis.com/${B}`, `https://STORAGE.GOOGLEAPIS.COM.evil.com/${B}`,
      `https://storage.googleapis.com:8443/${B}`, `https://storage.googleapis.com:443@evil.com/${B}`, `https://storage.googleapis.com./${B}`,
      `https://142.250.80.16/${B}`, `https://[::ffff:142.250.80.16]/${B}`, `https://2386843664/${B}`,
      `https://${B}.storage.googleapis.com/`, `https://storage.googleapis.com/${B}/sub`, `https://storage.googleapis.com//${B}`, `https://storage.googleapis.com/%2e%2e/${B}`, `https://storage.googleapis.com/${B}?x=1`, `https://storage.googleapis.com/${B}#f`,
      `https://storage.googleapis.com\\@evil.com/${B}`, `https://storage.googleapis.com/a/../${B}`, 'not a url', '',
    ];
    for (const url of bad) {
      const f = okFetch();
      await assert.rejects(uploadSignedFile(signed(url), Buffer.from('x'), 'text/csv', 'a.csv', { fetchImpl: f.fetchImpl, env: ENV }), /signed upload URL/, url);
      assert.equal(f.calls.length, 0, `nothing was sent to ${url}`);
    }
    const good = `https://storage.googleapis.com/${B}`;
    for (const env of [{}, { SEED_GCS_BUCKETS: '' }, { SEED_GCS_BUCKETS: ' , ' }]) {
      await assert.rejects(uploadSignedFile(signed(good), Buffer.from('x'), 'text/csv', 'a.csv', { fetchImpl: okFetch().fetchImpl, env }), /not local/);
    }
    for (const f of [{ key: 'k' }, { policy: 'p' }, undefined]) {
      assert.equal(isAllowedGcsUpload({ url: good, fields: f }, ENV), false);
    }
    assert.equal(isAllowedGcsUpload({ url: good, fields }, { SEED_GCS_BUCKETS: `a,${B}` }), true);
    assert.equal(isAllowedGcsUpload({ url: good, fields }, { SEED_GCS_BUCKETS: `${B.toUpperCase()}` }), false, 'exact match');
  });
  test('SEED_GCS_BUCKETS does not widen anything else: a local URL still works, another remote host is still refused, SEED_ALLOW_REMOTE is unchanged', async () => {
    const f = okFetch();
    await uploadSignedFile(signed('http://127.0.0.1:56603/upload', {}), Buffer.from('x'), 'text/csv', 'a.csv', { fetchImpl: f.fetchImpl, env: ENV });
    assert.equal(f.calls.length, 1);
    assert.deepEqual(Object.keys(f.calls[0].init).sort(), ['body', 'method'], 'the local request is unchanged');
    await assert.rejects(uploadSignedFile(signed('https://s3.amazonaws.com/bucket'), Buffer.from('x'), 'text/csv', 'a.csv', { fetchImpl: f.fetchImpl, env: ENV }), /not local/);
    await uploadSignedFile(signed('https://example.test/x'), Buffer.from('x'), 'text/csv', 'a.csv', { fetchImpl: f.fetchImpl, env: { SEED_ALLOW_REMOTE: '1' } });
  });
  test('the request to GCS carries the form only: no Authorization, cookie or other header, no redirect following, the file last', async () => {
    const f = okFetch();
    const env = { ...ENV, PLATFORM_URL: 'http://127.0.0.1:1', SEED_DEMO_PASSWORD_FILE: '/x', AUTHORIZATION: 'Bearer secret', COOKIE: 'a=b' };
    await uploadSignedFile(signed(`https://storage.googleapis.com/${B}`), Buffer.from('hello'), 'text/csv', 'a.csv', { fetchImpl: f.fetchImpl, env });
    const { init } = f.calls[0];
    assert.deepEqual(Object.keys(init).sort(), ['body', 'method', 'redirect']);
    assert.equal(init.redirect, 'error');
    assert.equal(init.method, 'POST');
    assert.ok(init.body instanceof FormData);
    const keys = [...init.body.keys()];
    assert.deepEqual(keys, ['key', 'policy', 'x-goog-signature', 'Content-Type', 'file'], 'the policy fields first, the file last');
    assert.ok(!JSON.stringify([...init.body.entries()].filter(([k]) => k !== 'file')).includes('secret'));
  });
  test('a failed upload reports the status, never the signed url', async () => {
    const fetchImpl = async () => ({ ok: false, status: 403, text: async () => 'SignatureDoesNotMatch' });
    await assert.rejects(uploadSignedFile(signed(`https://storage.googleapis.com/${B}`), Buffer.from('x'), 'text/csv', 'a.csv', { fetchImpl, env: ENV }), (e) => /403/.test(e.message) && !e.message.includes('storage.googleapis.com'));
  });
  test('a GCS XML error is summarised as Code and Details (the 200-character cut of the body used to lose them)', async () => {
    const xml = '<?xml version=\'1.0\' encoding=\'UTF-8\'?><Error><Code>InvalidPolicyDocument</Code><Message>Invalid argument.</Message><Details>Policy Condition failed: [&quot;eq&quot;, &quot;$Content-Type&quot;, &quot;application/pdf&quot;]</Details></Error>';
    assert.match(gcsErrorSummary(xml), /^Code=InvalidPolicyDocument Details=Policy Condition failed/);
    assert.equal(gcsErrorSummary('plain text '.repeat(30)).length, 200);
    const fetchImpl = async () => ({ ok: false, status: 400, text: async () => xml });
    await assert.rejects(uploadSignedFile(signed(`https://storage.googleapis.com/${B}`), Buffer.from('x'), 'text/csv', 'a.csv', { fetchImpl, env: ENV }), (e) => /400 Code=InvalidPolicyDocument Details=/.test(e.message) && !e.message.includes('storage.googleapis.com'));
  });
});
