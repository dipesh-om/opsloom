import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { KEY_PATHS, snapshotKey, treeIdsAt } from './snapshot-key.mjs';
import { WORLD_IMPORT_VERSION } from '../snapshot.mjs';
import { IMPORT_VERSION } from '../seed/sample-ops/rows.mjs';

const trees = KEY_PATHS.map((_, i) => String(i + 1).repeat(40).slice(0, 40));

describe('[platform] snapshot key', () => {
  test('KEY_PATHS is the content paths, the two builder files and the Sample Ops package with the tools that apply it, in order', () => {
    assert.deepEqual(KEY_PATHS, ['db', 'scripts/seed', 'apps/server/src', 'packages/types/src', 'packages/logic/src', 'packages/core/src', 'scripts/snapshot.mjs', 'scripts/lib/snapshot-build.mjs', 'examples/sample-ops', 'packages/cli/src', 'packages/config-format/src']);
  });

  test('the same inputs give the same 64-char hex key', () => {
    const k = snapshotKey({ tier: 't2', treeIds: trees });
    assert.match(k, /^[0-9a-f]{64}$/);
    assert.equal(snapshotKey({ tier: 't2', treeIds: [...trees] }), k);
  });

  test('changing any one tree id changes the key', () => {
    const k = snapshotKey({ tier: 't2', treeIds: trees });
    for (let i = 0; i < trees.length; i++) {
      const t = [...trees];
      t[i] = 'a'.repeat(40);
      assert.notEqual(snapshotKey({ tier: 't2', treeIds: t }), k, KEY_PATHS[i]);
    }
  });

  test('t1 and t2 differ for the same trees', () => {
    assert.notEqual(snapshotKey({ tier: 't1', treeIds: trees }), snapshotKey({ tier: 't2', treeIds: trees }));
  });

  test('importVersion changes the key', () => {
    assert.notEqual(snapshotKey({ tier: 't2', treeIds: trees, importVersion: '1' }), snapshotKey({ tier: 't2', treeIds: trees }));
    assert.notEqual(snapshotKey({ tier: 't2', treeIds: trees, importVersion: '1' }), snapshotKey({ tier: 't2', treeIds: trees, importVersion: '2' }));
  });

  test('the t2 world key carries the import version', () => {
    assert.equal(WORLD_IMPORT_VERSION['sample-ops'], IMPORT_VERSION);
    assert.notEqual(snapshotKey({ tier: 't2', treeIds: trees, importVersion: WORLD_IMPORT_VERSION['sample-ops'] }), snapshotKey({ tier: 't2', treeIds: trees }));
  });

  test('tier must be t1 or t2 and treeIds must match KEY_PATHS', () => {
    assert.throws(() => snapshotKey({ tier: 't0', treeIds: trees }), /tier/);
    assert.throws(() => snapshotKey({ tier: 't1', treeIds: trees.slice(1) }), /treeIds/);
    assert.throws(() => snapshotKey({ tier: 't1', treeIds: trees.map(() => 'tree\nx') }), /object ids/);
    assert.throws(() => snapshotKey({ tier: 't1', treeIds: trees, importVersion: '1' }), /only for t2/);
    assert.doesNotThrow(() => snapshotKey({ tier: 't2', treeIds: ['-', ...trees.slice(1)] }));
  });

  test('treeIdsAt returns one id per KEY_PATHS entry', () => {
    assert.equal(KEY_PATHS.length, 11);
    assert.equal(treeIdsAt('HEAD').length, 11);
  });

  test('a change under examples/sample-ops changes the t1 key', () => {
    const i = KEY_PATHS.indexOf('examples/sample-ops');
    assert.ok(i >= 0);
    const t = [...trees];
    t[i] = 'b'.repeat(40);
    assert.notEqual(snapshotKey({ tier: 't1', treeIds: t }), snapshotKey({ tier: 't1', treeIds: trees }));
  });

  test('treeIdsAt(HEAD) returns one entry per path', () => {
    const ids = treeIdsAt('HEAD');
    assert.equal(ids.length, KEY_PATHS.length);
    assert.ok(ids.every((x) => /^[0-9a-f]{40,64}$/.test(x)));
  });

  test('treeIdsAt gives - for a path missing at the ref', () => {
    // the empty tree has none of the paths
    assert.deepEqual(treeIdsAt('4b825dc642cb6eb9a060e54bf8d69288fbee4904'), KEY_PATHS.map(() => '-'));
  });

  test('treeIdsAt throws on an unknown or malformed ref', () => {
    assert.throws(() => treeIdsAt('no-such-ref-xyz'), /cannot resolve ref/);
    assert.throws(() => treeIdsAt('--help'), /bad ref/);
  });
});
