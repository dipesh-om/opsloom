import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const visual = join(root, 'packages', 'ui', 'visual');

/** A scratch repo layout (docker.sh finds the repo three levels above itself) with a fake @playwright/test version and an IMAGE pin. */
function scratch(playwrightVersion, pin) {
  const repo = mkdtempSync(join(tmpdir(), 'wb-visual-'));
  mkdirSync(join(repo, 'node_modules', '@playwright', 'test'), { recursive: true });
  writeFileSync(join(repo, 'node_modules', '@playwright', 'test', 'package.json'), JSON.stringify({ version: playwrightVersion }));
  const dir = join(repo, 'packages', 'ui', 'visual');
  mkdirSync(dir, { recursive: true });
  cpSync(join(visual, 'docker.sh'), join(dir, 'docker.sh'));
  if (pin !== null) writeFileSync(join(dir, 'IMAGE'), `${pin}\n`);
  return dir;
}

describe('[testing] visual docker image pin', () => {
  test('visual/IMAGE is a digest pin for the installed @playwright/test version', () => {
    const version = JSON.parse(readFileSync(join(root, 'node_modules', '@playwright', 'test', 'package.json'), 'utf8')).version;
    const pin = readFileSync(join(visual, 'IMAGE'), 'utf8').trim();
    assert.match(pin, new RegExp(`^mcr\\.microsoft\\.com/playwright:v${version.replace(/\./g, '\\.')}-noble@sha256:[0-9a-f]{64}$`));
  });

  // CI runs `npm ci`, so the version docker.sh resolves there is the locked one, not whatever is installed on a developer machine.
  test('visual/IMAGE is the image of the @playwright/test and playwright-core versions in package-lock.json', () => {
    const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8')).packages;
    const pin = readFileSync(join(visual, 'IMAGE'), 'utf8').trim();
    for (const name of ['@playwright/test', 'playwright-core', 'playwright']) {
      const locked = lock[`node_modules/${name}`]?.version;
      assert.ok(locked, `${name} is in package-lock.json`);
      assert.ok(pin.startsWith(`mcr.microsoft.com/playwright:v${locked}-noble@sha256:`), `visual/IMAGE (${pin.split('@')[0]}) must match ${name} ${locked} in package-lock.json: re-pin it (packages/ui/visual/README.md)`);
    }
  });

  // One value: any other pinned Playwright image in the repo (a workflow, a script, a Dockerfile) must be exactly visual/IMAGE.
  test('every other pinned Playwright image reference in the repo is exactly visual/IMAGE', () => {
    const pin = readFileSync(join(visual, 'IMAGE'), 'utf8').trim();
    const files = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter((f) => f && !f.startsWith('docs/testing/catalog/') && f !== 'scripts/visual-docker-pin.test.mjs' && f !== 'package-lock.json');
    const found = [];
    for (const f of files) {
      let text;
      try { text = readFileSync(join(root, f), 'utf8'); } catch { continue; }
      for (const m of text.matchAll(/mcr\.microsoft\.com\/playwright:v\d[^\s'"`)]*/g)) found.push({ f, ref: m[0] });
    }
    assert.ok(found.some((x) => x.f === 'packages/ui/visual/IMAGE'), 'the scan finds visual/IMAGE itself');
    for (const { f, ref } of found) assert.equal(ref, pin, `${f} pins ${ref}, which differs from visual/IMAGE`);
  });

  test('docker.sh refuses a pin recorded for another Playwright version instead of falling back to the floating tag', () => {
    const dir = scratch('9.9.9', `mcr.microsoft.com/playwright:v1.0.0-noble@sha256:${'a'.repeat(64)}`);
    const r = spawnSync('bash', [join(dir, 'docker.sh'), 'test'], { encoding: 'utf8' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /visual\/IMAGE does not match Playwright 9\.9\.9/);
  });

  test('the README describes that refusal, not a warning and fallback', () => {
    const readme = readFileSync(join(visual, 'README.md'), 'utf8');
    assert.doesNotMatch(readme, /falls back to the tag/);
    assert.match(readme, /refuses/);
  });
});
