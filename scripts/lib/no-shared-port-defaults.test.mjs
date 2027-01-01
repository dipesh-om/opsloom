import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { signInForToken } from './better-auth-token.mjs';
import { signInToken } from '../seed/lib/api.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
// a loopback URL on a port that belongs to whoever else runs on this box (3001-3005): a script must take its URL from env/arg, never default to one
const SHARED = /(?:127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\]):300[1-5]\b/;

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '.next' || name === 'fixtures') continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(mjs|cjs|js|ts|sh)$/.test(name) && !/\.test\.(mjs|ts)$/.test(name)) out.push(p);
  }
  return out;
}

describe('[platform] scripts never default to the shared dev ports 3001-3005', () => {
  test('no script or root npm script names one of them as a default', () => {
    // cutover/window1.sh greps a BUILD for the dev default 127.0.0.1:3003 to refuse it: a detector, not a default
    const files = [...walk(join(ROOT, 'scripts')).filter((f) => !f.endsWith('cutover/window1.sh'))];
    const hits = files.flatMap((f) => readFileSync(f, 'utf8').split('\n').map((l, i) => [f, i + 1, l]).filter(([, , l]) => SHARED.test(l)).map(([f, n]) => `${relative(ROOT, f)}:${n}`));
    const scripts = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).scripts;
    for (const [name, cmd] of Object.entries(scripts)) if (SHARED.test(cmd)) hits.push(`package.json scripts.${name}`);
    assert.deepEqual(hits, []);
  });

  test('signInForToken has no default origin: it refuses before sending anything', async () => {
    let called = false;
    await assert.rejects(() => signInForToken('http://127.0.0.1:57101', 'a@example.com', 'x', { fetch: async () => { called = true; return new Response('{}'); } }), /origin/i);
    assert.equal(called, false);
  });

  test('the seeder sign-in needs BUILDER_URL (no default origin)', async () => {
    let called = false;
    await assert.rejects(() => signInToken('alice', { env: { PLATFORM_URL: 'http://127.0.0.1:57101' }, fetch: async () => { called = true; return new Response('{}'); } }), /BUILDER_URL/);
    assert.equal(called, false);
  });
});
