import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { USERS, ROLES, CORE } from './data.mjs';
import { identitySql, DEV_PASSWORD_HASH } from './identity.mjs';
import fs from 'node:fs';

describe('[platform] T1 core identity sql', () => {
  const sql = identitySql();

  test('every user, role and the workspace appear; the platform user is a member of no workspace', () => {
    for (const u of USERS) assert.ok(sql.includes(u.email), u.email);
    for (const r of ROLES) assert.ok(sql.includes(`'${r.key}'`), r.key);
    assert.ok(sql.includes(CORE.id));
    const members = sql.slice(sql.indexOf('insert into public.workspace_members'), sql.indexOf('insert into public.workspace_quotas'));
    const platform = USERS.find((u) => u.platform);
    assert.ok(!members.includes(platform.id));
    assert.match(sql, new RegExp(`platform_members[^;]*${platform.id}[^;]*'platform_viewer'`));
  });

  test('exactly one owner member, and the workspace owner is that user', () => {
    const owner = USERS.find((u) => u.role === 'owner');
    assert.equal(USERS.filter((u) => u.role === 'owner').length, 1);
    assert.match(sql, new RegExp(`'${CORE.id}', 'Core'[^;]*'${owner.id}'`.replace("'Core'", "'Core', 'core', 'core'")));
  });

  test('idempotent: every insert has on conflict, the schema is create-if-not-exists', () => {
    const inserts = sql.match(/insert into/g).length;
    assert.equal(sql.match(/on conflict/g).length, inserts);
    assert.match(sql, /create schema if not exists data_core authorization wb_ddl/);
  });

  test('the password hash is the dev one from db/seed.dev.sql and nothing else secret is present', () => {
    assert.ok(fs.readFileSync(new URL('../../../db/seed.dev.sql', import.meta.url), 'utf8').includes(DEV_PASSWORD_HASH));
    assert.ok(!/secret|token|apikey/i.test(sql));
  });

  test('quotes in a value cannot break out of the script', () => {
    assert.ok(!sql.includes("''') "));
    assert.equal(sql.split("'").length % 2, 1); // balanced quotes
  });
});

describe('[platform] T1 core seed entry', () => {
  test('loads the identity first, seeds as the owner in the core workspace, then the outsider tickets as zed', async () => {
    const { runCore } = await import('../core.mjs');
    const calls = [];
    const owner = USERS.find((u) => u.role === 'owner');
    const ids = await runCore({
      loadIdentity: async (sql) => calls.push(['identity', sql.includes(CORE.id)]),
      apiFor: async (email) => (calls.push(['api', email]), { who: email }),
      seed: async (api, o) => (calls.push(['seed', api.who, o.ws]), { ok: 1 }),
      outsider: async (o) => calls.push(['outsider', (await o.as()).who]),
      log: () => {},
    });
    assert.deepEqual(calls, [['identity', true], ['api', owner.email], ['seed', owner.email, CORE.id], ['api', 'zed@example.com'], ['outsider', 'zed@example.com']]);
    assert.deepEqual(ids, { ok: 1 });
  });
});

describe('[platform] T1 core workflow definitions pass the server request schemas', () => {
  test('every row/lookup/query binding carries a table that exists in the core tables', async () => {
    const { WORKFLOWS, TABLES, refsOf } = await import('./data.mjs');
    const R = refsOf();
    const seen = [];
    const walk = (n) => {
      if (Array.isArray(n)) return n.forEach(walk);
      if (!n || typeof n !== 'object') return;
      if (Array.isArray(n.bindings) && n.functionId) for (const b of n.bindings) seen.push(b);
      Object.values(n).forEach(walk);
    };
    for (const w of WORKFLOWS) walk(w.build(R));
    assert.ok(seen.length >= 1, 'the expense check has a binding');
    for (const b of seen) {
      if (['row', 'lookup', 'query'].includes(b.kind)) {
        assert.ok(b.table, `binding ${b.name} (${b.kind}) has no table`);
        assert.ok(TABLES[b.table], `binding ${b.name} names unknown table ${b.table}`);
      }
    }
  });

  test('states, transitions, access, timers and emitters parse with the request schemas the seed sends them to', async () => {
    const { WORKFLOWS, refsOf } = await import('./data.mjs');
    const { StateInputSchema, TransitionInputSchema, TransitionAccessInputSchema, StateTimerInputSchema, EmitterInputSchema } = await import('@wb/types');
    const { transitionBody, accessBody } = await import('../lib/core-wire.mjs');
    for (const w of WORKFLOWS) {
      const d = w.build(refsOf());
      for (const s of d.states) StateInputSchema.parse(s);
      for (const t of d.transitions) {
        TransitionInputSchema.parse(transitionBody(t));
        TransitionAccessInputSchema.parse(accessBody(t));
      }
      for (const t of d.timers) StateTimerInputSchema.parse(t);
      for (const e of d.emitters) EmitterInputSchema.parse(e);
    }
  });
});
