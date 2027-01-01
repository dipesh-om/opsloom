// [platform] The demo password: public dev default, a private 0400/0600 file when named, and the file required on the live ports.
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { demoPassword, readDemoPasswordFile, DEV_PASSWORD } from './demo-password.mjs';
import { apiAs } from './api.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dp-'));
const SECRET = 'correct horse battery staple';
const file = (name, content, mode) => { const p = path.join(dir, name); fs.writeFileSync(p, content, { mode }); fs.chmodSync(p, mode); return p; };

describe('[platform] seed demo password', () => {
  test('unset: the public dev password; set: the file content with the trailing newline dropped', () => {
    assert.equal(demoPassword({}), DEV_PASSWORD);
    assert.equal(demoPassword({ SEED_DEMO_PASSWORD_FILE: file('a', `${SECRET}\n`, 0o400) }), SECRET);
    assert.equal(demoPassword({ SEED_DEMO_PASSWORD_FILE: file('b', `${SECRET}\r\n`, 0o600) }), SECRET);
    assert.equal(demoPassword({ SEED_DEMO_PASSWORD_FILE: file('c', ` ${SECRET} `, 0o600) }), ` ${SECRET} `, 'inner and leading spaces are part of the password');
  });
  test('the live ports never fall back to the public password', () => {
    assert.throws(() => demoPassword({ SEED_ALLOW_SHARED_PORT: '1' }), /needs SEED_DEMO_PASSWORD_FILE/);
    assert.equal(demoPassword({ SEED_ALLOW_SHARED_PORT: '1', SEED_DEMO_PASSWORD_FILE: file('d', SECRET, 0o400) }), SECRET);
  });
  test('refuses a missing, empty, group/world-accessible, writable-by-others, directory or multi-line file, without leaking content', () => {
    assert.throws(() => readDemoPasswordFile(path.join(dir, 'nope')), /cannot be read/);
    assert.throws(() => readDemoPasswordFile(file('e', '\n', 0o400)), /is empty/);
    assert.throws(() => readDemoPasswordFile(file('f', '   \n', 0o400)), /is empty/);
    for (const mode of [0o644, 0o640, 0o604, 0o660, 0o700, 0o444]) {
      assert.throws(() => readDemoPasswordFile(file(`m${mode.toString(8)}`, SECRET, mode)), (e) => /mode 0400 or 0600/.test(e.message) && !e.message.includes(SECRET), mode.toString(8));
    }
    assert.throws(() => readDemoPasswordFile(dir), /not a regular file/);
    assert.throws(() => readDemoPasswordFile(file('pub', `${DEV_PASSWORD}\n`, 0o400)), (e) => /public dev password/.test(e.message));
    const real = file('target', SECRET, 0o400); const link = path.join(dir, 'link'); fs.symlinkSync(real, link);
    assert.throws(() => readDemoPasswordFile(link), /cannot be read/);
    assert.throws(() => readDemoPasswordFile(file('g', `${SECRET}\nsecond\n`, 0o400)), (e) => /one line/.test(e.message) && !e.message.includes(SECRET));
    assert.throws(() => readDemoPasswordFile(file('h', SECRET, 0o400), { uid: -2 }), /not owned/);
  });
  test('sign-in sends the file password, and a bad file stops it before any request', async () => {
    const calls = [];
    const fetch = async (url, init) => { calls.push({ url: String(url), body: init?.body }); return new Response(JSON.stringify({ token: 't' }), { status: 200, headers: { 'content-type': 'application/json' } }); };
    const env = { PLATFORM_URL: 'http://127.0.0.1:59998', BUILDER_URL: 'http://127.0.0.1:56301', SEED_DEMO_PASSWORD_FILE: file('i', `${SECRET}\n`, 0o400) };
    await apiAs('carol', { fetch, env });
    assert.equal(JSON.parse(calls[0].body).password, SECRET);
    calls.length = 0;
    await assert.rejects(() => apiAs('carol', { fetch, env: { ...env, SEED_DEMO_PASSWORD_FILE: file('j', SECRET, 0o644) } }), /mode 0400 or 0600/);
    assert.equal(calls.length, 0);
  });
});
