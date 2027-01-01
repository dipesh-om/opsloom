import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { offlineCheck } from './offline-check.mjs';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), 'offline-check.mjs');
const made = [];
after(() => made.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

function site(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'offline-check-'));
  made.push(dir);
  for (const [p, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    fs.writeFileSync(path.join(dir, p), body);
  }
  return dir;
}

describe('[testing] docs site offline check', () => {
  it('offlineCheck finds an https:// script or font reference in built HTML', () => {
    const dir = site({
      'index.html': '<html><head><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter"><script src="https://cdn.example.com/x.js"></script></head><body><a href="https://example.com/doc">prose link</a></body></html>',
      'assets/a.css': '@import url("https://fonts.example.com/a.css"); .x { background: url(//cdn.example.com/i.png) }',
    });
    const { externalRefs } = offlineCheck(dir);
    assert.ok(externalRefs.some((r) => r.includes('https://fonts.googleapis.com')));
    assert.ok(externalRefs.some((r) => r.includes('https://cdn.example.com/x.js')));
    assert.ok(externalRefs.some((r) => r.includes('assets/a.css') && r.includes('fonts.example.com')));
    assert.ok(externalRefs.some((r) => r.includes('//cdn.example.com/i.png')));
    assert.ok(!externalRefs.some((r) => r.includes('example.com/doc')), 'a plain anchor is not a request');
    const cli = spawnSync('node', [CLI, dir], { encoding: 'utf8' });
    assert.equal(cli.status, 1);
    assert.match(cli.stdout + cli.stderr, /fonts\.googleapis\.com/);
  });

  it('offlineCheck passes the built site', () => {
    const dir = site({
      'index.html': '<html><head><link rel="stylesheet" href="/assets/css/styles.css"><script src="/assets/js/main.js" defer></script></head><body><a href="https://example.com/doc">docs</a><svg xmlns="http://www.w3.org/2000/svg"></svg></body></html>',
      'assets/css/styles.css': '.a { background: url(/img/x.png) } @font-face { src: url(../fonts/a.woff2) }',
      'assets/js/main.js': 'console.log("https://example.com is a string, not a tag")',
    });
    assert.deepEqual(offlineCheck(dir), { externalRefs: [] });
    assert.equal(spawnSync('node', [CLI, dir], { encoding: 'utf8' }).status, 0);
  });
});
