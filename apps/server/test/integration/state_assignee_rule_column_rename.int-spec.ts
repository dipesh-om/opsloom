import { DbService } from '../../src/db/db.service';
import { renameColumnInAssigneeRules } from '../../src/modules/engine/rename-key';
import { createTestApp, type TestApp } from '../support/app';
import { makeAccessTable } from '../support/access-tables';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, makeWorkflowFixture, makeWorkspace } from '../support/factories';

describe('[workflows] assignee rule follows a column key rename (SP3-00 R9-0)', () => {
  let t: TestApp;
  let db: DbService;
  let ws: string;
  let tableId: string;
  beforeAll(async () => {
    t = await createTestApp();
    db = t.app.get(DbService);
    ws = (await makeWorkspace('alice')).id;
    tableId = (await makeAccessTable(ws, 'jobs', { stage: 'status', stage2: 'status', owner: 'member' })).table.id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  const colRule = (columnKey: string) => JSON.stringify({ kind: 'column', columnKey, onEmpty: { kind: 'unassigned' } });
  const ruleOf = async (stateId: string) => (await adminSql<{ r: unknown }>(`select assignee_rule as r from states where id = $1`, [stateId]))[0]?.r;
  const rename = (from: string, to: string, dryRun = false) => db.withWorker(ws, 'rename-column', (tx) => renameColumnInAssigneeRules(tx, ws, tableId, from, to, dryRun));

  test('draft rules of bound workflows are rewritten; published ones are kept and counted; other tables and kinds are untouched', async () => {
    const draft = await makeWorkflowFixture(ws, { status: 'draft', states: ['a', 'b'], transitions: [], bindTo: { tableId, statusColumnKey: 'stage' } });
    const published = await makeWorkflowFixture(ws, { status: 'draft', states: ['a', 'b'], transitions: [], bindTo: { tableId, statusColumnKey: 'stage2' } });
    const unbound = await makeWorkflowFixture(ws, { status: 'draft', states: ['a', 'b'], transitions: [] });
    const roleRule = JSON.stringify({ kind: 'role', roleKey: 'owner', onEmpty: { kind: 'unassigned' } });
    await adminSql(`update states set assignee_rule = $2::jsonb where id = $1`, [draft.states.a, colRule('owner')]);
    await adminSql(`update states set assignee_rule = $2::jsonb where id = $1`, [draft.states.b, roleRule]);
    await adminSql(`update states set assignee_rule = $2::jsonb where id = $1`, [published.states.a, colRule('owner')]);
    await adminSql(`update states set assignee_rule = $2::jsonb where id = $1`, [unbound.states.a, colRule('owner')]);
    await adminSql(`update workflow_versions set status = 'published', published_at = now() where id = $1`, [published.versionId]);

    expect(await rename('owner', 'assignee', true)).toEqual({ rewritten: 1, kept: 1 });
    expect(await ruleOf(draft.states.a!)).toMatchObject({ columnKey: 'owner' });

    expect(await rename('owner', 'assignee')).toEqual({ rewritten: 1, kept: 1 });
    expect(await ruleOf(draft.states.a!)).toEqual({ kind: 'column', columnKey: 'assignee', onEmpty: { kind: 'unassigned' } });
    expect(await ruleOf(draft.states.b!)).toMatchObject({ kind: 'role', roleKey: 'owner' });
    expect(await ruleOf(published.states.a!)).toMatchObject({ columnKey: 'owner' });
    expect(await ruleOf(unbound.states.a!)).toMatchObject({ columnKey: 'owner' });
  });
});
