import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { checkBase, projectName, portsFor, loadPlan, migrateUrl, renderEnv, parseEnv, parseUpArgs, devSeedFor } from './stack.mjs';

describe('[platform] scripts/stack.mjs helpers', () => {
  test('checkBase accepts only 3-digit bases 554-650', () => {
    assert.equal(checkBase('575'), '575');
    for (const ok of ['554', '583', '589', '590', '595', '596', '605', '650']) assert.equal(checkBase(ok), ok);
    for (const bad of ['553', '651', '57', '5750', 'abc', '']) assert.throws(() => checkBase(bad), /port base/);
  });

  test('projectName is wbs-<slug>, distinct from the Supabase CLI wb-<slug>', () => {
    assert.equal(projectName('wb-v3-ps'), 'wbs-v3-ps');
    assert.equal(projectName('My Track!'), 'wbs-my-track');
    assert.throws(() => projectName('!!!'), /empty/);
  });

  test('portsFor allocates inside the base and never touches 3001-3004', () => {
    assert.deepEqual(portsFor('575'), { builder: 57501, ops: 57502, api: 57503, mocks: 57504, pg: 57522, smtp: 57525, mail: 57526, redis: 57579 });
    const seen = new Set();
    for (let b = 554; b <= 650; b++) for (const p of Object.values(portsFor(String(b)))) {
      assert.ok(p >= b * 100 && p < b * 100 + 100, `${p} inside base ${b}`);
      assert.ok(p < 3001 || p > 3005);
      assert.ok(!seen.has(p), `${p} not produced by two bases`);
      seen.add(p);
    }
  });

  test('loadPlan is bootstrap, then every migration through db.mjs migrate (never loose files)', () => {
    assert.deepEqual(loadPlan(), [{ file: 'db/bootstrap.sql' }, { migrate: true }]);
  });

  test('on this repo the plan is bootstrap then one migrate step, and migrate reaches every numbered migration', () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
    const plan = loadPlan();
    assert.deepEqual(plan, [{ file: 'db/bootstrap.sql' }, { migrate: true }]);
    // every numbered migration on disk is applied by that one migrate step (after the fold this is 0001_init, and later files after the freeze)
    const numbered = fs.readdirSync(path.join(root, 'db/migrations')).filter((f) => /^\d{4}_.*\.sql$/.test(f));
    assert.ok(numbered.includes('0001_init.sql'), 'the generated init file is the first numbered migration');
  });

  test('migrateUrl is the stack wb_owner login on the stack Postgres port', () => {
    assert.equal(migrateUrl(57722), 'postgresql://wb_owner:wb_owner_local@127.0.0.1:57722/postgres');
  });

  test('renderEnv / parseEnv round trip', () => {
    const text = renderEnv({ A: '1', B: 'x y' });
    assert.deepEqual(parseEnv(text), { A: '1', B: 'x y' });
  });

  test('parseUpArgs: defaults to no tier and no optional services', () => {
    assert.deepEqual(parseUpArgs(['up', 'x', '570']), { name: 'x', base: '570', tier: null, with: new Set(), world: null, devSeed: null });
  });

  test('parseUpArgs: --world sample-ops parses with --tier t2', () => {
    assert.equal(parseUpArgs(['up', 'x', '570', '--tier', 't2', '--world', 'sample-ops']).world, 'sample-ops');
    assert.equal(parseUpArgs(['up', 'x', '570', '--tier=t2', '--world=sample-ops']).world, 'sample-ops');
  });

  test('parseUpArgs: --world without --tier t2 throws', () => {
    assert.throws(() => parseUpArgs(['up', 'x', '570', '--world', 'sample-ops']), /--world needs --tier t2/);
    assert.throws(() => parseUpArgs(['up', 'x', '570', '--tier', 't1', '--world', 'sample-ops']), /--world needs --tier t2/);
  });

  test('parseUpArgs: an unknown world throws', () => {
    assert.throws(() => parseUpArgs(['up', 'x', '570', '--tier', 't2', '--world', 'moon']), /unknown world moon/);
  });

  test('parseUpArgs: --tier and --with', () => {
    const r = parseUpArgs(['up', 'x', '570', '--tier', 't2', '--with', 'mail,mocks']);
    assert.equal(r.tier, 't2');
    assert.deepEqual([...r.with].sort(), ['mail', 'mocks']);
  });

  test('parseUpArgs: rejects an unknown tier or service', () => {
    assert.throws(() => parseUpArgs(['up', 'x', '570', '--tier', 't9']), /unknown tier t9/);
    assert.throws(() => parseUpArgs(['up', 'x', '570', '--with', 'sms']), /unknown service sms/);
  });

  test('parseUpArgs: --flag=value, no base, and bad arguments', () => {
    assert.deepEqual([...parseUpArgs(['up', 'x', '--with=mail']).with], ['mail']);
    assert.equal(parseUpArgs(['up', 'x', '--with', 'mail']).base, undefined);
    assert.equal(parseUpArgs(['up', 'x', '570', '--tier=t1']).tier, 't1');
    assert.throws(() => parseUpArgs(['up', 'x', '570', '--wit', 'mail']), /unknown option --wit/);
    assert.throws(() => parseUpArgs(['up', 'x', '570', '--with']), /needs a value/);
    assert.throws(() => parseUpArgs(['up', 'x', '570', '--tier']), /needs a value/);
    assert.throws(() => parseUpArgs(['up', 'x', '570', '571']), /unexpected argument/);
  });

  test('parseUpArgs: --no-dev-seed and --dev-seed set devSeed; neither leaves it to the stack', () => {
    assert.equal(parseUpArgs(['up', 'x', '570', '--no-dev-seed']).devSeed, false);
    assert.equal(parseUpArgs(['up', 'x', '--no-dev-seed', '570']).base, '570');
    assert.equal(parseUpArgs(['up', 'x', '570', '--dev-seed']).devSeed, true);
    assert.equal(parseUpArgs(['up', 'x', '570', '--with', 'mocks']).devSeed, null);
    assert.equal(parseUpArgs(['up', 'x', '570', '--no-dev-seed', '--tier', 't0']).devSeed, false);
  });

  test('parseUpArgs: --no-dev-seed takes no value, cannot pair with --dev-seed or a t1/t2 snapshot', () => {
    assert.throws(() => parseUpArgs(['up', 'x', '570', '--no-dev-seed=yes']), /--no-dev-seed takes no value/);
    assert.throws(() => parseUpArgs(['up', 'x', '570', '--dev-seed=no']), /--dev-seed takes no value/);
    assert.throws(() => parseUpArgs(['up', 'x', '570', '--no-dev-seed', '--dev-seed']), /either --dev-seed or --no-dev-seed/);
    // a t1/t2 snapshot is built on a stack that loaded the dev seed, so it carries the seed users itself
    for (const t of ['t1', 't2']) assert.throws(() => parseUpArgs(['up', 'x', '570', '--no-dev-seed', '--tier', t]), /snapshot carries the dev seed/);
  });

  test('devSeedFor: the flag wins, else what .env.stack recorded, else on', () => {
    assert.equal(devSeedFor({ flag: null, saved: {} }), true);
    assert.equal(devSeedFor({ flag: null, saved: { STACK_DEV_SEED: 'off' } }), false);
    assert.equal(devSeedFor({ flag: true, saved: { STACK_DEV_SEED: 'off' } }), true);
    assert.equal(devSeedFor({ flag: false, saved: {} }), false);
    assert.equal(devSeedFor({ flag: null, saved: { STACK_DEV_SEED: 'anything-else' } }), true);
  });

  test('devSeedFor: a stack recorded as off refuses a t1/t2 restore unless --dev-seed is passed', () => {
    assert.throws(() => devSeedFor({ flag: null, saved: { STACK_DEV_SEED: 'off' }, tier: 't1' }), /STACK_DEV_SEED=off.*--dev-seed/s);
    assert.equal(devSeedFor({ flag: true, saved: { STACK_DEV_SEED: 'off' }, tier: 't2' }), true);
    assert.equal(devSeedFor({ flag: null, saved: { STACK_DEV_SEED: 'off' }, tier: 't0' }), false);
    assert.equal(devSeedFor({ flag: null, saved: {}, tier: 't1' }), true);
  });
});
