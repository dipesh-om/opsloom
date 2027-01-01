import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { gcsError, postForm } from './gcs-upload-smoke.mjs';

const SCRIPT = fileURLToPath(new URL('./gcs-upload-smoke.mjs', import.meta.url));

// Only the pure parts and the refusals run here: the script itself talks to real GCS and is run on the VM.
describe('[platform] gcs-upload-smoke helpers', () => {
  const xml = '<?xml version=\'1.0\' encoding=\'UTF-8\'?><Error><Code>InvalidPolicyDocument</Code><Message>Invalid argument.</Message><Details>Policy Condition failed: [&quot;eq&quot;, &quot;$Content-Type&quot;, &quot;text/plain&quot;]</Details></Error>';

  test('gcsError keeps only Code and Details of a GCS XML error', () => {
    assert.match(gcsError(xml), /^Code=InvalidPolicyDocument Details=Policy Condition failed/);
    assert.doesNotMatch(gcsError(xml), /Invalid argument|<|xml/);
    assert.equal(gcsError('<html>nope</html>'), '(no error body)');
    assert.equal(gcsError(''), '(no error body)');
  });

  test('postForm sends the fields first and the file last, with no other header, and reports status and error only', async () => {
    let seen;
    const srv = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        seen = { method: req.method, headers: req.headers, body: Buffer.concat(chunks).toString('latin1') };
        res.statusCode = 400;
        res.end(xml);
      });
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    try {
      const url = `http://127.0.0.1:${srv.address().port}/bucket/`;
      const r = await postForm({ url, fields: { key: 'k', policy: 'P', 'x-goog-signature': 'S', 'Content-Type': 'text/plain' } }, 'hello', 'text/plain');
      assert.equal(r.status, 400);
      assert.match(r.error, /^Code=InvalidPolicyDocument /);
      assert.ok(!r.error.includes(url) && !r.error.includes('S'.repeat(1) + 'ignature'));
      assert.equal(seen.method, 'POST');
      assert.equal(seen.headers.authorization, undefined);
      assert.equal(seen.headers.cookie, undefined);
      const names = [...seen.body.matchAll(/form-data; name="([^"]+)"/g)].map((m) => m[1]);
      assert.deepEqual(names, ['key', 'policy', 'x-goog-signature', 'Content-Type', 'file']);
    } finally {
      srv.close();
    }
  });

  test('a network failure is status 0 and names no address', async () => {
    const r = await postForm({ url: 'http://127.0.0.1:1/bucket/', fields: {} }, 'x', 'text/plain');
    assert.equal(r.status, 0);
    assert.doesNotMatch(r.error, /127\.0\.0\.1/);
  });

  test('without GCS_SMOKE=1 it refuses before touching anything (exit 2)', () => {
    const r = spawnSync('node', [SCRIPT], { env: { PATH: process.env.PATH, GCS_BUCKET_TABLE_FILES: 'b' }, encoding: 'utf8' });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /GCS_SMOKE=1/);
  });
  test('with STORAGE_EMULATOR_HOST set it refuses (exit 2)', () => {
    const r = spawnSync('node', [SCRIPT], { env: { PATH: process.env.PATH, GCS_SMOKE: '1', GCS_BUCKET_TABLE_FILES: 'b', STORAGE_EMULATOR_HOST: 'http://127.0.0.1:1' }, encoding: 'utf8' });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /STORAGE_EMULATOR_HOST/);
  });
  test('without a bucket it refuses (exit 2)', () => {
    const r = spawnSync('node', [SCRIPT], { env: { PATH: process.env.PATH, GCS_SMOKE: '1' }, encoding: 'utf8' });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /GCS_BUCKET_TABLE_FILES/);
  });
});
