import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

const script = path.join(import.meta.dirname, 'link-next-cache.sh');
let dir;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-next-cache-')); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
const link = (target, to) => spawnSync('bash', [script, target, to], { encoding: 'utf8' });

describe('[platform] the Next build cache link', () => {
  test('no .next yet: the link is made and points at the kept directory', () => {
    const target = path.join(dir, 'kept/app');
    const to = path.join(dir, 'app/.next/cache');
    assert.equal(link(target, to).status, 0);
    assert.equal(fs.readlinkSync(to), target);
  });

  test('a real .next/cache directory is replaced by the link, never nested: nothing is created inside the kept directory', () => {
    const target = path.join(dir, 'kept/app');
    const to = path.join(dir, 'app/.next/cache');
    fs.mkdirSync(path.join(to, 'webpack'), { recursive: true });
    assert.equal(link(target, to).status, 0);
    assert.equal(fs.lstatSync(to).isSymbolicLink(), true);
    assert.equal(fs.readlinkSync(to), target);
    assert.deepEqual(fs.readdirSync(target), []);
    assert.equal(fs.existsSync(path.join(target, 'app')), false);
  });

  test('a link from an earlier run (even to another key) is repointed, and what the kept directory holds survives', () => {
    const old = path.join(dir, 'kept/old/app');
    const target = path.join(dir, 'kept/new/app');
    const to = path.join(dir, 'app/.next/cache');
    assert.equal(link(old, to).status, 0);
    fs.writeFileSync(path.join(old, 'keep.txt'), 'x');
    assert.equal(link(target, to).status, 0);
    assert.equal(fs.readlinkSync(to), target);
    assert.equal(fs.readFileSync(path.join(old, 'keep.txt'), 'utf8'), 'x');
    assert.equal(link(target, to).status, 0); // running it twice changes nothing
    assert.deepEqual(fs.readdirSync(target), []);
  });

  test('a plain file in the way is replaced; missing arguments fail with the usage', () => {
    const to = path.join(dir, 'cache');
    fs.writeFileSync(to, 'x');
    assert.equal(link(path.join(dir, 't'), to).status, 0);
    assert.equal(fs.lstatSync(to).isSymbolicLink(), true);
    const r = spawnSync('bash', [script], { encoding: 'utf8' });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /usage: link-next-cache\.sh/);
  });
});
