import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { CORE_TENANT, SAMPLE_OPS_TENANT, T1_STAND_IN, currentTier, emailFor, memberLabel, queryFor, tenantFor, worldOf } from './tenant.ts';

describe('[testing] e2e tenant by seed tier', () => {
  test('E2E_TIER=t2 selects T2, anything else T1 (the tier no longer picks the workspace)', () => {
    assert.equal(currentTier({}), 't1');
    assert.equal(currentTier({ E2E_TIER: 't2' }), 't2');
    assert.equal(currentTier({ E2E_TIER: 'bogus' }), 't1');
    assert.equal(currentTier({ E2E_TIER: 't1' }), 't1');
  });

  test('the workspace is core on both tiers unless E2E_WORLD names sample-ops', () => {
    for (const tier of ['t1', 't2'] as const) {
      assert.deepEqual(tenantFor(tier, {}), CORE_TENANT);
      assert.deepEqual(tenantFor(tier, { E2E_WORLD: 'bogus' }), CORE_TENANT);
      assert.deepEqual(tenantFor(tier, { E2E_WORLD: 'sample-ops' }), SAMPLE_OPS_TENANT);
    }
    assert.equal(worldOf({}), 'core');
    assert.equal(CORE_TENANT.slug, 'core');
    assert.equal(CORE_TENANT.id, 'cccccccc-0000-0000-0000-000000000001');
  });

  test('emails: <role>@core.example.com in the core and Sample Ops worlds, <name>@example.com for the platform staff and the outsider', () => {
    assert.equal(emailFor('alice', 't2', {}), 'owner@core.example.com');
    assert.equal(emailFor('alice', 't1', {}), 'owner@core.example.com');
    assert.equal(emailFor('kiran', 't2', {}), 'finance@core.example.com');
    assert.equal(emailFor('zed', 't2', {}), 'zed@example.com');
  });

  test('the platform staff and the Globex outsider keep their @example.com sign-in in every world', () => {
    for (const u of ['pat', 'quinn', 'vera', 'zed']) {
      assert.equal(emailFor(u, 't1', {}), `${u}@example.com`);
      assert.equal(emailFor(u, 't2', { E2E_WORLD: 'sample-ops' }), `${u}@example.com`);
    }
    assert.equal(emailFor('dave', 't1', {}), 'onboarding_agent@core.example.com');
    assert.equal(emailFor('erin', 't1', {}), 'verification_manager@core.example.com');
  });

  test('the picker label and the search word of a core person: the plain full name, and one word with no space that only that person matches', async () => {
    const { USERS } = await import('../../seed/core/data.mjs');
    assert.equal(memberLabel('carol', {}), 'Core City Manager');
    assert.equal(queryFor('carol', {}), 'city');
    assert.equal(queryFor('dave', {}), 'onboarding');
    for (const u of ['carol', 'dave', 'erin', 'frank', 'gita', 'hari', 'kiran']) {
      const q = queryFor(u, {});
      assert.ok(!q.includes(' '), u);
      const hits = USERS.filter((x: { name: string; full: string }) => `${x.full} ${x.name}@core.example.com`.toLowerCase().includes(q));
      assert.equal(hits.length, 1, `${u}: ${q}`);
    }
  });

  test('a user without a core stand-in is refused, naming the way out', () => {
    assert.throws(() => emailFor('ivan', 't1', {}), /no stand-in/);
    assert.throws(() => emailFor('ivan', 't2', {}), /no stand-in/);
  });

  test('every stand-in is a user of the core seed', async () => {
    const { USERS } = await import('../../seed/core/data.mjs');
    const names = new Set(USERS.map((u: { name: string }) => u.name));
    for (const role of Object.values(T1_STAND_IN)) assert.ok(names.has(role), role);
  });

  test('the Sample Ops tenant is the one the seed creates', async () => {
    const { SAMPLE_OPS } = await import('../../seed/sample-ops/ids.mjs');
    assert.deepEqual({ slug: SAMPLE_OPS_TENANT.slug, id: SAMPLE_OPS_TENANT.id }, { slug: SAMPLE_OPS.slug, id: SAMPLE_OPS.id });
  });
});
