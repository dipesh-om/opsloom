import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { Out } from './output.ts';
import type { Io } from './io.ts';
import { run } from './main.ts';
import { CLI_FORMAT_VERSION, MIGRATORS, upgrade, upgradePackage, type Migrator } from './commands/upgrade.ts';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wb-upgrade-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const manifest = (v: number): string => `name: fleet\nformatVersion: ${v}\nminPlatformVersion: "1.0.0"\n`;
function io(): { io: Io; out: () => string } {
  let out = '';
  return { io: { stdout: { write: (s) => ((out += s), true) }, stderr: { write: (s) => ((out += s), true) }, stdin: Readable.from([]), env: {}, cwd: dir, home: dir, platform: 'linux', keychain: false }, out: () => out };
}
/** Fictional v1 to v2 step: `modules` moves into a `features` list, and the version bump is left to wb upgrade. */
const fake: Migrator = { from: 1, migrate: (files) => new Map([...files].map(([p, t]) => [p, p === 'workspace/settings.yaml' ? t.replace('modules:', 'features:') : t])) };

describe('[platform] wb upgrade', () => {
  it('upgrade runs the fake migrator and bumps formatVersion', () => {
    writeFileSync(join(dir, 'wb.yaml'), manifest(1));
    mkdirSync(join(dir, 'workspace'));
    writeFileSync(join(dir, 'workspace/settings.yaml'), 'modules: []\ndefaultRoleKeys: []\n');
    const t = io();
    upgrade(new Out(t.io, false), { dir, migrators: [fake], target: 2 });
    assert.match(readFileSync(join(dir, 'wb.yaml'), 'utf8'), /formatVersion: 2/);
    assert.equal(readFileSync(join(dir, 'workspace/settings.yaml'), 'utf8'), 'features: []\ndefaultRoleKeys: []\n');
    assert.match(t.out(), /from formatVersion 1 to 2/);
  });

  it('is a no-op at the CLI version and with the real (empty) registry', async () => {
    assert.equal(CLI_FORMAT_VERSION, 1);
    assert.deepEqual(MIGRATORS, []);
    writeFileSync(join(dir, 'wb.yaml'), manifest(1));
    const t = io();
    assert.equal(await run(['upgrade', '--dir', dir], t.io), 0);
    assert.equal(readFileSync(join(dir, 'wb.yaml'), 'utf8'), manifest(1));
    assert.match(t.out(), /nothing to do/);
  });

  it('refuses a package newer than the CLI, and a gap in the migrators, without changing anything', () => {
    const files = new Map([['wb.yaml', manifest(3)]]);
    assert.throws(() => upgradePackage(files, [fake], 2), /newer than this CLI/);
    assert.throws(() => upgradePackage(new Map([['wb.yaml', manifest(1)]]), [], 2), /no migrator from formatVersion 1/);
    assert.throws(() => upgradePackage(new Map([['wb.yaml', manifest(1)]]), [fake], 3), /no migrator from formatVersion 2/);
    assert.throws(() => upgradePackage(new Map(), [fake], 2), /wb\.yaml not found/);
    assert.throws(() => upgradePackage(new Map([['wb.yaml', 'name: x\n']]), [fake], 2), /no valid formatVersion/);
  });

  it('writes nothing when a later step is missing (all or nothing)', () => {
    writeFileSync(join(dir, 'wb.yaml'), manifest(1));
    assert.throws(() => upgrade(new Out(io().io, false), { dir, migrators: [fake], target: 3 }), /no migrator/);
    assert.equal(readFileSync(join(dir, 'wb.yaml'), 'utf8'), manifest(1));
  });
});
