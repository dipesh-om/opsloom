import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { runGraph, validateGraph, type StepOutcome } from './graph.ts';
import { defineStep, type Step } from './step.ts';

const step = (id: string, dependsOn: string[] = []): Step =>
  defineStep<unknown, unknown>({ id, dependsOn, source: { source: 'legacy', sql: 'select 1' }, transform: () => ({ rows: [] }), target: { table: 't', legacyKey: 'id' } });

const done: StepOutcome = { status: 'done' };
const tick = (): Promise<void> => new Promise((r) => setImmediate(r));

describe('[platform] migrate-kit step graph', () => {
  test('runs_in_dependency_order', async () => {
    const seen: string[] = [];
    const out = await runGraph([step('c', ['b']), step('b', ['a']), step('a')], {
      concurrency: 4,
      run: async (s) => (seen.push(s.id), done),
    });
    assert.deepEqual(seen, ['a', 'b', 'c']);
    assert.equal(out.ok, true);
    assert.deepEqual(out.steps, { a: 'done', b: 'done', c: 'done' });
  });

  test('runs_independent_steps_in_parallel_up_to_limit', async () => {
    let live = 0;
    let peak = 0;
    const run = async (): Promise<StepOutcome> => {
      peak = Math.max(peak, ++live);
      await tick();
      await tick();
      live--;
      return done;
    };
    await runGraph([step('a'), step('b'), step('c'), step('d')], { concurrency: 2, run });
    assert.equal(peak, 2);
    live = 0;
    peak = 0;
    await runGraph([step('a'), step('b'), step('c'), step('d')], { concurrency: 4, run });
    assert.equal(peak, 4);
  });

  test('failed_step_skips_dependants_only', async () => {
    const seen: string[] = [];
    const out = await runGraph([step('a'), step('b', ['a']), step('c', ['b']), step('x')], {
      concurrency: 4,
      run: async (s) => (seen.push(s.id), s.id === 'a' ? { status: 'failed', code: 'source_down' } : done),
    });
    assert.deepEqual(out.steps, { a: 'failed', b: 'skipped', c: 'skipped', x: 'done' });
    assert.equal(out.ok, false);
    assert.ok(!seen.includes('b') && !seen.includes('c'));
  });

  test('a_thrown_error_counts_as_a_failure', async () => {
    const out = await runGraph([step('a'), step('b', ['a'])], { concurrency: 1, run: async () => { throw new Error('boom'); } });
    assert.deepEqual(out.steps, { a: 'failed', b: 'skipped' });
  });

  test('rejects_cycles', async () => {
    const cyc = [step('a', ['b']), step('b', ['a'])];
    assert.throws(() => validateGraph(cyc), /cycle in step graph: a -> b -> a/);
    await assert.rejects(runGraph(cyc, { concurrency: 1, run: async () => done }), /cycle/);
    assert.throws(() => defineStep({ id: 'a', dependsOn: ['a'], source: { source: 's', sql: 'x' }, transform: () => ({ rows: [] }), target: { table: 't', legacyKey: 'id' } }), /itself/);
  });

  test('rejects_unknown_dependencies_and_duplicate_ids', () => {
    assert.throws(() => validateGraph([step('a', ['nope'])]), /unknown step nope/);
    assert.throws(() => validateGraph([step('a'), step('a')]), /duplicate step id: a/);
  });

  test('only_runs_selected_and_their_deps_when_asked', async () => {
    const seen: string[] = [];
    const out = await runGraph([step('a'), step('b', ['a']), step('c', ['b']), step('x')], {
      concurrency: 4,
      only: ['b'],
      run: async (s) => (seen.push(s.id), done),
    });
    assert.deepEqual(seen, ['a', 'b']);
    assert.deepEqual(out.steps, { a: 'done', b: 'done', c: 'not_selected', x: 'not_selected' });
    assert.equal(out.ok, true);
    await assert.rejects(runGraph([step('a')], { concurrency: 1, only: ['zz'], run: async () => done }), /unknown step: zz/);
  });
});
