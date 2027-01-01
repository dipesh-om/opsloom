import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isLocalUrl } from './shots.mjs';
import { checkShots, parseManifest, refFrom } from './lib/shots-manifest.mjs';

const SHOTS = path.join(path.dirname(fileURLToPath(import.meta.url)), 'shots.mjs');
const shot = (over = {}) => ({ id: 'ops-grid', app: 'ops', path: '/sample-ops/t/work_orders', viewport: [1440, 900], theme: 'light', waitFor: '[data-testid=grid]', usedBy: ['README.md'], ...over });

let tmp;
let stub;
let stubUrl;
let workspaces = [{ slug: 'sample-ops' }];
before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shots-'));
  stub = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/auth/sign-in/email') res.setHeader('set-cookie', 'session=abc; Path=/').end('{}');
    else if (req.url === '/v1/auth/token') res.end(JSON.stringify({ token: 'a.b.c' }));
    else if (req.url === '/v1/workspaces') res.end(JSON.stringify(workspaces));
    else res.statusCode = 404, res.end('{}');
  });
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  stubUrl = `http://127.0.0.1:${stub.address().port}`;
});
after(() => {
  stub.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function run(args, env = {}) {
  return new Promise((resolve) => {
    const p = spawn('node', [SHOTS, ...args], { env: { PATH: process.env.PATH, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    p.on('close', (code) => resolve({ code, out }));
  });
}

const manifest = (shots) => {
  const p = path.join(tmp, `m-${Math.random().toString(36).slice(2)}.json`);
  fs.writeFileSync(p, JSON.stringify(shots));
  return p;
};
const stackEnv = (over = {}) => ({ WB_SERVER_URL: stubUrl, WB_OPS_URL: stubUrl, WB_BUILDER_URL: stubUrl, WB_ADMIN_URL: stubUrl, WB_SHOTS_PASSWORD: 'not-a-real-password', WB_SHOTS_EMAIL: 'tara@example.test', ...over });

describe('[testing] docs shots', () => {
  it('shots: workspace key other than sample-ops exits 3', async () => {
    workspaces = [{ slug: 'other-space' }];
    const r = await run(['--manifest', manifest([shot()])], stackEnv());
    workspaces = [{ slug: 'sample-ops' }];
    assert.equal(r.code, 3, r.out);
    assert.match(r.out, /not in the sample-ops workspace/);
    assert.ok(!r.out.includes('not-a-real-password'));
  });

  it('shots: a non-local base URL exits 3', async () => {
    const r = await run(['--manifest', manifest([shot()])], stackEnv({ WB_OPS_URL: 'https://example.test' }));
    assert.equal(r.code, 3, r.out);
    assert.match(r.out, /not a local address/);
  });

  it('shots: a missing password exits 3 and a capture path outside sample-ops exits 2', async () => {
    const r = await run(['--manifest', manifest([shot()])], stackEnv({ WB_SHOTS_PASSWORD: '' }));
    assert.equal(r.code, 3, r.out);
    const bad = await run(['--manifest', manifest([shot({ path: '/other/t/x' })])], stackEnv());
    assert.equal(bad.code, 2, bad.out);
    assert.match(bad.out, /must be under \/sample-ops/);
  });

  it('manifest: the builder is held to /w/sample-ops and the admin console is not workspace-scoped', () => {
    assert.deepEqual(parseManifest(JSON.stringify([shot({ id: 'b', app: 'builder', path: '/w/sample-ops/forms' }), shot({ id: 'a', app: 'admin', path: '/jobs' })])).errors, []);
    assert.match(parseManifest(JSON.stringify([shot({ app: 'builder', path: '/sample-ops/forms' })])).errors[0], /under \/w\/sample-ops/);
  });

  it('manifest: dot segments, encoded separators and fragments cannot leave the workspace', () => {
    for (const bad of ['/sample-ops/../other/t/x', '/sample-ops/%2e%2e/other', '/sample-ops/a%2Fb', '/sample-ops/t/x#y', '/sample-ops/./t']) {
      assert.ok(parseManifest(JSON.stringify([shot({ path: bad })])).errors.length > 0, bad);
    }
    assert.ok(parseManifest(JSON.stringify([shot({ id: 'b', app: 'builder', path: '/w/sample-ops/../../settings' })])).errors.length > 0);
    assert.deepEqual(parseManifest(JSON.stringify([shot({ path: '/sample-ops/t/work_orders?view=a' })])).errors, []);
  });

  it('isLocalUrl: loopback only, no userinfo', () => {
    for (const ok of ['http://127.0.0.1:5601', 'http://localhost:1', 'http://[::1]:5']) assert.ok(isLocalUrl(ok), ok);
    for (const bad of ['http://127.0.0.1@evil.test', 'http://localhost.evil.test', 'https://example.test', 'ftp://127.0.0.1', 'http://user:pw@127.0.0.1', 'nonsense']) assert.ok(!isLocalUrl(bad), bad);
  });

  it('shots --check: an image with a title is a reference', () => {
    const out = checkShots({ shots: [shot()], files: ['README.md', 'docs/assets/shots/ops-grid.png'], read: () => '![g](docs/assets/shots/ops-grid.png "Grid")' });
    assert.deepEqual(out, []);
  });

  it('shots: --only with no ids and a trailing-slash URL', async () => {
    assert.equal((await run(['--only', ',', '--manifest', manifest([shot()])])).code, 2);
  });

  it('shots: a missing base URL exits 3 (no default stack)', async () => {
    const r = await run(['--manifest', manifest([shot()])], stackEnv({ WB_OPS_URL: '' }));
    assert.equal(r.code, 3, r.out);
    assert.match(r.out, /WB_OPS_URL is not set/);
  });

  it('shots: usage errors exit 2', async () => {
    assert.equal((await run(['--nope'])).code, 2);
    assert.equal((await run(['--only', 'missing', '--manifest', manifest([shot()])])).code, 2);
  });

  it('shots --check: a PNG without an id and an id without a PNG are reported', () => {
    const files = ['README.md', 'docs/assets/shots/stray.png'];
    const out = checkShots({ shots: [shot()], files, read: () => `![grid](${refFrom('README.md', 'ops-grid')})` });
    assert.ok(out.some((l) => l.startsWith('ops-grid: no PNG')), out.join('\n'));
    assert.ok(out.some((l) => l.includes('stray.png') && l.includes('without an id')), out.join('\n'));
  });

  it('shots --check: a usedBy page that does not reference its shot is reported', () => {
    const files = ['README.md', 'docs/concepts/a.md', 'docs/assets/shots/ops-grid.png'];
    const text = { 'README.md': '# readme\n', 'docs/concepts/a.md': `![x](${refFrom('docs/concepts/a.md', 'ops-grid')})\n` };
    const s = shot({ usedBy: ['README.md', 'docs/concepts/a.md'] });
    const out = checkShots({ shots: [s], files, read: (p) => text[p] });
    assert.deepEqual(out, ['ops-grid: README.md does not reference docs/assets/shots/ops-grid.png']);
  });

  it('shots --check: a docs reference to an unknown shot is reported, a full set is clean', () => {
    const files = ['README.md', 'docs/assets/shots/ops-grid.png'];
    const ok = checkShots({ shots: [shot()], files, read: () => '![g](docs/assets/shots/ops-grid.png)' });
    assert.deepEqual(ok, []);
    const bad = checkShots({ shots: [shot()], files, read: () => '![g](docs/assets/shots/ops-grid.png) ![h](docs/assets/shots/ghost.png)' });
    assert.equal(bad.length, 1);
    assert.match(bad[0], /ghost/);
  });

  it('manifest: rejects duplicate ids, bad apps and viewports', () => {
    const { errors } = parseManifest(JSON.stringify([shot(), shot({ app: 'x', viewport: [1, 2] })]));
    assert.ok(errors.some((e) => /duplicate id/.test(e)));
    assert.ok(errors.some((e) => /app must be/.test(e)));
    assert.ok(errors.some((e) => /viewport/.test(e)));
  });

  it('manifest: open must be a list of non-empty selectors', () => {
    assert.deepEqual(parseManifest(JSON.stringify([shot({ open: ['a:has-text("Work orders")'] })])).errors, []);
    assert.ok(parseManifest(JSON.stringify([shot({ open: 'a' })])).errors.some((e) => /open must be a list/.test(e)));
    assert.ok(parseManifest(JSON.stringify([shot({ open: [''] })])).errors.some((e) => /open must be a list/.test(e)));
  });

  it('shots --check: two ids whose PNGs have identical bytes are reported', () => {
    const files = ['README.md', 'docs/assets/shots/ops-grid.png', 'docs/assets/shots/ops-record.png'];
    const shots = [shot(), shot({ id: 'ops-record' })];
    const read = () => '![g](docs/assets/shots/ops-grid.png) ![r](docs/assets/shots/ops-record.png)';
    const same = checkShots({ shots, files, read, bytes: () => Buffer.from('png') });
    assert.deepEqual(same, ['ops-record: identical image bytes to ops-grid (a shot must show something its sibling does not)']);
    const distinct = checkShots({ shots, files, read, bytes: (p) => Buffer.from(p) });
    assert.deepEqual(distinct, []);
  });
});
