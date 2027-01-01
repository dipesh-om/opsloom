// AVAILBATCH-1204: the batched available-transitions check behind My tasks and Recent runs answers EXACTLY what `PipelineService.available`
// (the code behind GET /v1/runs/:id/available-transitions) answers, for every running run and every reader, over every check:
// row edit scope, role, condition, hub scope (and the "can edit the scoped column" half), assignee, four eyes, optional.
//
// Differential: the same reader, the same runs, two paths. Mutation proof (run by the reviewer on a stack; each one-line change to the
// BATCH loader must turn this spec red, and a checkout restores it):
//   M1 edit scope   access/transition-facts.ts            loadRowsWithFlags  `editable: edit === true`            -> `editable: true`
//   M2 condition    engine/pipeline/available-batch.ts   step 3             `row = toRowDTO(...).values`           -> `row = {}`
//   M3 hub scope    engine/pipeline/available-batch.ts   hubEdit            `p.facts.hubEdit = await answer`       -> `p.facts.hubEdit = false`
//   M4 assignee     engine/pipeline/available-batch.ts   assigned           `p.facts.assigned = <set.has(...)>`    -> `p.facts.assigned = true`
//   M5 four eyes    engine/pipeline/available-batch.ts   fourEyes           `last.get(...) ?? null`                -> `{ actorId: null }`
//   M8 admin bypass  engine/pipeline/available-batch.ts   hubEdit            the batch asks hubEdit for an admin too (drop the `admin` skip) -> leela goes red
// Readers: alice (owner), erin (approver: edits everything), bob (`scoped`: edits only rows named 'ok'), carol (`viewer`: view only),
// dave (`quiet`: edits everything but the region column is read-only for him, so a hub scope on region is not lifted by him), frank (admin with the
// same restriction: the admin bypass lifts it), leela (admin who CAN edit region: M8), gita (two roles), hari (no allowed role), isha (view scope hides
// rows), jaya (API key), kiran (assignee whose membership is suspended). Rows: archived, created_by condition, `from null` optional, draft-state standalone.
import { randomUUID } from 'node:crypto';
import type { AvailableTransitionDTO, TableMeta } from '@wb/types';
import type { TenantContext } from '../../src/common/request-context';
import { AvailableBatch } from '../../src/modules/engine/pipeline/available-batch';
import { AvailableMemo } from '../../src/modules/engine/pipeline/available-memo';
import { PipelineService } from '../../src/modules/engine/pipeline/pipeline.service';
import { createTestApp, type TestApp } from '../support/app';
import { assignAccessRow, insertAccessRows, makeAccessTable } from '../support/access-tables';
import { adminClient, adminSql } from '../support/db';
import { addRole, addRunHistoryEntry, dropCreatedWorkspaces, makeRunningRunRaw, makeWorkflowFixture, makeWorkspace, setColumnLevel, setGrant, setRoleKeys } from '../support/factories';
import { SEED, type SeedUser } from '../support/tokens';

const KEYS = ['t_plain', 't_other_role', 't_cond', 't_creator', 't_hub', 't_assignee', 't_four', 't_any']; // t_draft_only is offered only on the draft-state standalone run, which the all-readers differential covers

type Reader = { name: string; user: SeedUser; apiKey?: boolean };
const READERS: Reader[] = [
  { name: 'alice owner', user: 'alice' },
  { name: 'erin approver', user: 'erin' },
  { name: 'bob scoped edit', user: 'bob' },
  { name: 'carol viewer', user: 'carol' },
  { name: 'dave quiet', user: 'dave' },
  { name: 'frank admin+quiet', user: 'frank' },
  { name: 'leela admin who edits the scoped column', user: 'leela' },
  { name: 'gita two roles', user: 'gita' },
  { name: 'hari no allowed role', user: 'hari' },
  { name: 'isha view-scoped', user: 'isha' },
  { name: 'jaya api key', user: 'jaya', apiKey: true },
  { name: 'kiran suspended assignee', user: 'kiran' },
];

describe('[engine] the batched available check equals PipelineService.available', () => {
  let t: TestApp;
  let ws: string;
  let items: TableMeta;
  const runs: { id: string; what: string }[] = [];

  const ctxFor = async (r: Reader): Promise<TenantContext> => {
    const [m] = await adminSql<{ role: string; role_keys: string[]; attributes: unknown }>(`select role, role_keys, attributes from public.workspace_members where workspace_id = $1 and user_id = $2`, [ws, SEED.users[r.user]]);
    return {
      workspaceId: ws,
      actor: { kind: 'user', userId: SEED.users[r.user], roles: [m.role, ...m.role_keys], attributes: (m.attributes as Record<string, unknown>) ?? {}, ...(r.apiKey ? { apiKeyId: randomUUID() } : {}) },
      requestId: `test-${randomUUID()}`,
    } as TenantContext;
  };
  const single = async (ctx: TenantContext, id: string): Promise<AvailableTransitionDTO[] | null | string> => {
    try {
      return await t.app.get(PipelineService).available(ctx, id, { knownReadable: true });
    } catch (err) {
      if ((err as { code?: string }).code === 'not_found') return null;
      return `threw ${(err as Error).message}`;
    }
  };

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { erin: 'member', bob: 'member', carol: 'member', dave: 'member', frank: 'admin', leela: 'admin', gita: 'member', hari: 'member', isha: 'member', jaya: 'member', kiran: 'member' })).id;
    for (const r of ['approver', 'scoped', 'viewer', 'quiet', 'outsider', 'vscoped']) await addRole(ws, r, []);
    await setRoleKeys(ws, 'erin', ['approver']);
    await setRoleKeys(ws, 'bob', ['scoped']);
    await setRoleKeys(ws, 'carol', ['viewer']);
    await setRoleKeys(ws, 'dave', ['quiet']);
    await setRoleKeys(ws, 'frank', ['quiet']);
    await setRoleKeys(ws, 'leela', ['approver']);
    await setRoleKeys(ws, 'gita', ['scoped', 'viewer']);
    await setRoleKeys(ws, 'hari', ['outsider']);
    await setRoleKeys(ws, 'isha', ['vscoped']);
    await setRoleKeys(ws, 'jaya', ['approver']);
    await setRoleKeys(ws, 'kiran', ['approver']);
    items = await makeAccessTable(ws, 'items', { stage: 'status', name: 'text', region: 'text' });
    await setGrant(ws, items.table.id, 'approver', ['view', 'edit'], {});
    await setGrant(ws, items.table.id, 'scoped', ['view', 'edit'], { edit: { '==': [{ var: 'row.name' }, 'ok'] } });
    await setGrant(ws, items.table.id, 'viewer', ['view'], {});
    await setGrant(ws, items.table.id, 'quiet', ['view', 'edit'], {});
    await setGrant(ws, items.table.id, 'outsider', ['view'], {});
    await setGrant(ws, items.table.id, 'vscoped', ['view', 'edit'], { view: { '==': [{ var: 'row.region' }, 'eu'] } });
    await setColumnLevel(ws, items.table.id, 'region', 'quiet', 'read');

    const roles = ['approver', 'scoped', 'viewer', 'quiet', 'vscoped'];
    const wf = await makeWorkflowFixture(ws, {
      status: 'published',
      states: ['draft', 'active', 'done'],
      transitions: [
        { key: 't_plain', allowedRoles: roles, from: 'active', to: 'done' },
        { key: 't_other_role', allowedRoles: ['nobody'], from: 'active', to: 'done' },
        { key: 't_cond', allowedRoles: roles, from: 'active', to: 'done', condition: { '==': [{ var: 'row.name' }, 'ok'] } },
        { key: 't_creator', allowedRoles: roles, from: 'active', to: 'done', condition: { '==': [{ var: 'row.created_by' }, { var: 'actor.id' }] } },
        { key: 't_hub', allowedRoles: roles, from: 'active', to: 'done', hubScope: { '==': [{ var: 'row.region' }, 'eu'] } },
        { key: 't_assignee', allowedRoles: roles, from: 'active', to: 'done', requireAssignee: true },
        { key: 't_four', allowedRoles: roles, from: 'active', to: 'done', fourEyes: { notActorOf: 'prep' } },
        { key: 't_any', allowedRoles: roles, from: null, to: 'done' },
        { key: 't_draft_only', allowedRoles: roles, from: 'draft', to: 'done' },
      ],
      bindTo: { tableId: items.table.id, statusColumnKey: 'stage' },
    });
    const c = await adminClient();
    try {
      await c.query('begin');
      await c.query('set local session_replication_role = replica');
      await c.query(`update public.transitions set optional = true where version_id = $1 and key = 't_any'`, [wf.versionId]);
      await c.query('commit');
    } finally {
      c.release();
    }
    const statusColumnId = items.columnsByKey.get('stage')!.id;
    const history: Record<string, (SeedUser | null)[]> = { none: [], erin: ['erin'], gita: ['gita'], system: [null], 'erin then frank': ['erin', 'frank'] };
    let n = 0;
    for (const name of ['ok', 'no']) {
      for (const region of ['eu', 'us']) {
        for (const [h, who] of Object.entries(history)) {
          const creator = n % 2 === 0 ? SEED.users.alice : SEED.users.erin;
          const [rowId] = await insertAccessRows(items, [{ createdBy: creator, values: { name, region, stage: 'active' } }]);
          if (n % 2 === 0) await assignAccessRow(ws, items, rowId, SEED.users.erin, statusColumnId);
          if (n % 3 === 0) await assignAccessRow(ws, items, rowId, SEED.users.gita, statusColumnId);
          if (n % 4 === 0) await assignAccessRow(ws, items, rowId, SEED.users.frank, statusColumnId);
          if (n % 2 === 1) await assignAccessRow(ws, items, rowId, SEED.users.jaya, statusColumnId);
          await assignAccessRow(ws, items, rowId, SEED.users.kiran, statusColumnId); // kiran is suspended below: never an active assignee
          const run = await makeRunningRunRaw(ws, wf, { tableId: items.table.id, rowId, statusColumnId, stateKey: 'active' });
          for (const actor of who) await addRunHistoryEntry(ws, run.id, { transitionKey: 'prep', actorId: actor === null ? null : SEED.users[actor] });
          runs.push({ id: run.id, what: `${name}/${region}/history ${h}/#${n}` });
          n++;
        }
      }
    }
    await adminSql(`update public.workspace_members set status = 'suspended' where workspace_id = $1 and user_id = $2`, [ws, SEED.users.kiran]);
    const [archived] = await insertAccessRows(items, [{ createdBy: SEED.users.erin, values: { name: 'ok', region: 'eu', stage: 'active' } }]);
    await adminSql(`update "${items.schema}"."${items.physicalName}" set archived_at = now() where id = $1`, [archived]);
    runs.push({ id: (await makeRunningRunRaw(ws, wf, { tableId: items.table.id, rowId: archived, statusColumnId, stateKey: 'active' })).id, what: 'archived row' });
    runs.push({ id: (await makeRunningRunRaw(ws, wf, { stateKey: 'active' })).id, what: 'standalone' });
    runs.push({ id: (await makeRunningRunRaw(ws, wf, { stateKey: 'draft' })).id, what: 'standalone in draft' });
    const done = await makeRunningRunRaw(ws, wf, { stateKey: 'active' });
    await adminSql(`update public.workflow_runs set status = 'completed' where id = $1`, [done.id]);
    runs.push({ id: done.id, what: 'not running' });
    const [rowGone] = await insertAccessRows(items, [{ createdBy: SEED.users.alice, values: { name: 'ok', region: 'eu', stage: 'active' } }]);
    const gone = await makeRunningRunRaw(ws, wf, { tableId: items.table.id, rowId: rowGone, statusColumnId, stateKey: 'active' });
    await adminSql(`delete from "${items.schema}"."${items.physicalName}" where id = $1`, [rowGone]);
    runs.push({ id: gone.id, what: 'row gone' });
  }, 180_000);

  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test.each(READERS.map((r) => [r.name, r] as const))('%s: batch == single for every run', async (_n, reader) => {
    const ctx = await ctxFor(reader);
    const batch = await t.app.get(AvailableBatch).many(ctx, runs.map((r) => r.id), new AvailableMemo());
    for (const [i, r] of runs.entries()) {
      const s = await single(ctx, r.id);
      if (reader.user === 'hari' && r.what === 'row gone') {
        // the documented difference: every candidate is role-refused, so the batch never reads the (deleted) row
        expect({ run: r.what, single: s, batch: batch[i] }).toEqual({ run: r.what, single: null, batch: [] });
        continue;
      }
      expect({ run: r.what, answer: batch[i] }).toEqual({ run: r.what, answer: s });
    }
  });

  test('the same holds in several batches sharing one request memo, and for a reversed order', async () => {
    const ctx = await ctxFor(READERS[1]);
    const memo = new AvailableMemo();
    const ids = runs.map((r) => r.id);
    const first = await t.app.get(AvailableBatch).many(ctx, ids.slice(0, 10), memo);
    const rest = await t.app.get(AvailableBatch).many(ctx, ids.slice(10).reverse(), memo);
    const got = [...first, ...[...rest].reverse()];
    for (const [i, r] of runs.entries()) expect({ run: r.what, answer: got[i] }).toEqual({ run: r.what, answer: await single(ctx, r.id) });
  });

  test('the fixture exercises every check: each transition is available to some reader on some run and refused to another', async () => {
    const seen = new Map<string, { yes: number; no: number }>(KEYS.map((k) => [k, { yes: 0, no: 0 }]));
    for (const reader of READERS) {
      const ctx = await ctxFor(reader);
      const bound = runs.filter((r) => r.what.includes('#'));
      const batch = await t.app.get(AvailableBatch).many(ctx, bound.map((r) => r.id), new AvailableMemo());
      for (const a of batch) {
        const keys = new Set((a ?? []).map((x) => x.key));
        for (const k of KEYS) seen.get(k)![keys.has(k) ? 'yes' : 'no']++;
      }
    }
    for (const k of KEYS) {
      expect({ k, yes: seen.get(k)!.yes > 0 }).toEqual({ k, yes: true });
      expect({ k, no: seen.get(k)!.no > 0 }).toEqual({ k, no: true });
    }
  });

  test('a run that is not running offers nothing and a run whose row is gone is dropped (null), as the per-run path answers', async () => {
    const ctx = await ctxFor(READERS[0]);
    const [done, gone] = await t.app.get(AvailableBatch).many(ctx, [runs.find((r) => r.what === 'not running')!.id, runs.find((r) => r.what === 'row gone')!.id], new AvailableMemo());
    expect(done).toEqual([]);
    expect(gone).toBeNull();
  });
});
