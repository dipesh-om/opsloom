import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { SAMPLE_OPS } from './ids.mjs';
import { USERS } from './identity.mjs';
import { runSampleOps } from '../sample-ops.mjs';

function deps(settings = {}) {
  const calls = [];
  const api = (who) => ({
    get: async (p) => (calls.push([who, 'GET', p]), { settings }),
    patch: async (p, b) => (calls.push([who, 'PATCH', p, b]), {}),
    put: async (p, b) => (calls.push([who, 'PUT', p, b]), {}),
  });
  return {
    calls,
    o: {
      tier: 't1',
      loadIdentity: async () => calls.push(['identity']),
      apiFor: async (email) => api(email.split('@')[0]),
      tokenFor: async (email) => `tok-${email.split('@')[0]}`,
      server: 'http://127.0.0.1:1',
      log: () => {},
      apply: async (a) => (calls.push(['apply', await a.ownerToken(), await a.approverToken(), a.ws]), { planId: 'p', deploymentId: 'd' }),
      extras: async () => calls.push(['extras']),
      load: async (_api, _lines, o) => (calls.push(['load', o.liveRuns]), { rows: 202, runs: 120 }),
    },
  };
}

describe('[platform] Sample Ops T1 entry', () => {
  test('identity, apply as owner with the approver, attributes, extras, rows, and the marker last', async () => {
    const { calls, o } = deps();
    const r = await runSampleOps(o);
    assert.deepEqual(r, { rows: 202, runs: 120 });
    const tags = calls.map((c) => c[1] === 'PATCH' ? `PATCH ${c[2]}` : c[0] === 'owner' || c[0] === 'technician' ? `${c[0]} ${c[1]} ${c[2]}` : c[0]);
    assert.equal(tags[0], 'identity');
    const put = calls.findIndex((c) => c[1] === 'PUT');
    assert.deepEqual(calls[put].slice(1), ['PUT', `/v1/workspaces/${SAMPLE_OPS.id}/config/policy`, { environment: 'local' }]);
    assert.ok(put < calls.findIndex((c) => c[0] === 'apply'));
    assert.ok(tags.indexOf('apply') < tags.indexOf('extras') && tags.indexOf('extras') < tags.indexOf('load'));
    const apply = calls.find((c) => c[0] === 'apply');
    assert.deepEqual(apply.slice(1), ['tok-owner', 'tok-approver', SAMPLE_OPS.id]);
    const last = calls.at(-1);
    assert.deepEqual(last.slice(1), ['PATCH', `/v1/workspaces/${SAMPLE_OPS.id}`, { settings: { sampleOpsSeed: 'complete' } }]);
    const tech = USERS.find((u) => u.region);
    assert.ok(calls.some((c) => c[2] === `/v1/workspaces/${SAMPLE_OPS.id}/members/${tech.id}` && c[3].attributes.region === 'north'));
  });

  test('the apply runs with the workspace in UTC and the Kolkata timezone is restored right after it', async () => {
    const { calls, o } = deps();
    await runSampleOps(o);
    const tz = (v) => calls.findIndex((c) => c[1] === 'PATCH' && c[3]?.settings?.timezone === v);
    const apply = calls.findIndex((c) => c[0] === 'apply');
    assert.ok(tz('UTC') >= 0 && tz('UTC') < apply, 'UTC before the apply (the server checks a rule date against the workspace day, the calculated columns against the UTC day)');
    assert.ok(tz('Asia/Kolkata') > apply && tz('Asia/Kolkata') < calls.findIndex((c) => c[3]?.settings?.sampleOpsApplied === true));
  });

  test('a re-run of an applied package leaves the timezone alone', async () => {
    const { calls, o } = deps({ sampleOpsApplied: true });
    await runSampleOps(o);
    assert.ok(!calls.some((c) => c[3]?.settings?.timezone));
  });

  test('a workspace already marked complete is left alone', async () => {
    const { calls, o } = deps({ sampleOpsSeed: 'complete' });
    await runSampleOps(o);
    assert.ok(!calls.some((c) => ['apply', 'extras', 'load'].includes(c[0])));
    assert.ok(!calls.some((c) => c[1] === 'PATCH'));
  });

  test('a re-run after a failed row load does not apply the package again', async () => {
    const { calls, o } = deps({ sampleOpsApplied: true });
    await runSampleOps(o);
    assert.ok(!calls.some((c) => c[0] === 'apply' || c[1] === 'PUT'));
    assert.ok(calls.some((c) => c[0] === 'load'));
  });

  test('the applied marker is written right after the apply, before the rows', async () => {
    const { calls, o } = deps();
    await runSampleOps(o);
    const marker = calls.findIndex((c) => c[1] === 'PATCH' && c[3]?.settings?.sampleOpsApplied === true);
    assert.ok(marker > calls.findIndex((c) => c[0] === 'apply') && marker < calls.findIndex((c) => c[0] === 'load'));
  });

  test('t2 loads through the import loader instead of /v1 rows, and the marker is still last', async () => {
    const { calls, o } = deps();
    const r = await runSampleOps({ ...o, tier: 't2', sql: async () => [], loadT2: async (_api, x) => (calls.push(['loadT2', x.ws]), { rows: 50000, runs: 30000 }) });
    assert.deepEqual(r, { rows: 50000, runs: 30000 });
    assert.ok(!calls.some((c) => c[0] === 'load'));
    assert.ok(calls.findIndex((c) => c[0] === 'extras') < calls.findIndex((c) => c[0] === 'loadT2'));
    assert.equal(calls.at(-1)[3].settings.sampleOpsSeed, 'complete');
  });

  test('an unknown tier is refused', async () => {
    await assert.rejects(runSampleOps({ ...deps().o, tier: 't0' }), /tier must be t1 or t2/);
  });
});

describe('[platform] snapshot t1 seed order', () => {
  test('t1 runs the core seed, then Sample Ops; t2 the same with the t2 import', async () => {
    const { seedScripts } = await import('../../snapshot.mjs');
    assert.deepEqual(seedScripts('t1'), [['scripts/seed/core.mjs'], ['scripts/seed/sample-ops.mjs', '--tier', 't1']]);
    // T2 contains T1: the `core` workspace the @core specs sign in to comes first
    assert.deepEqual(seedScripts('t2'), [['scripts/seed/core.mjs'], ['scripts/seed/sample-ops.mjs', '--tier', 't2']]);
  });
});
