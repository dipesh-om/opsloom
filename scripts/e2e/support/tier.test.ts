import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { runTier, tierGate, tierProblem, type StackFacts } from './tier.ts';

describe('[testing] e2e seed tier', () => {
  test('a stack of the wrong tier fails with the exact message', () => {
    assert.equal(tierProblem({ required: 't2', stackTier: 't1' }), 'stack has tier t1, these tests need t2: run stack.mjs up --tier t2');
  });

  test('matching tiers pass, and t2 serves a t1 run', () => {
    assert.equal(tierProblem({ required: 't1', stackTier: 't1' }), null);
    assert.equal(tierProblem({ required: 't2', stackTier: 't2' }), null);
    assert.equal(tierProblem({ required: 't1', stackTier: 't2' }), null);
  });

  test('a stack with no tier is reported', () => {
    assert.equal(tierProblem({ required: 't1', stackTier: null }), 'stack has no seed tier, these tests need t1: run stack.mjs up --tier t1');
  });
});

describe('[testing] e2e tier gate', () => {
  const facts = (f: Partial<StackFacts>) => async (): Promise<StackFacts> => ({ stackTier: null, coreWorkspace: false, ...f });

  test('runTier: E2E_TIER decides, t1 when unset, a bad value throws', () => {
    assert.equal(runTier({ E2E_TIER: 't1' }), 't1');
    assert.equal(runTier({ E2E_TIER: 't2' }), 't2');
    assert.equal(runTier({}), 't1');
    assert.throws(() => runTier({ E2E_TIER: 'T1' }), /must be t1 or t2/);
  });

  test('a t1 stack with the core workspace passes a t1 run and fails a t2 run, naming the fix', async () => {
    const f = facts({ stackTier: 't1', coreWorkspace: true });
    assert.equal(await tierGate({ env: { E2E_TIER: 't1' }, facts: f }), null);
    assert.match((await tierGate({ env: { E2E_TIER: 't2' }, facts: f }))!, /stack.mjs up --tier t2/);
  });

  test('a t2 stack without the core workspace fails a core run', async () => {
    const f = facts({ stackTier: 't2', coreWorkspace: false });
    assert.match((await tierGate({ env: { E2E_TIER: 't1' }, facts: f }))!, /no `core` workspace/);
    assert.equal(await tierGate({ env: { E2E_TIER: 't2' }, facts: f }), null);
  });

  test('a stack with no tier fails; E2E_SKIP_DEMO_CHECK=1 skips the gate without reading facts', async () => {
    assert.ok(await tierGate({ env: {}, facts: facts({}) }));
    const boom = async (): Promise<StackFacts> => { throw new Error('no db'); };
    assert.equal(await tierGate({ env: { E2E_SKIP_DEMO_CHECK: '1' }, facts: boom }), null);
  });
});
