// The table, binding and publish operations compose inside ONE caller-owned `withDdl` transaction (their `…InTx` helpers):
// no permission check, post-commit work handed back instead of run. The first caller is the config apply.
import type { TypeSchema } from '@wb/types';
import { sql } from 'kysely';
import type { PostCommit } from '../../src/common/post-commit';
import { runPostCommit } from '../../src/common/post-commit';
import type { TenantContext } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { BindingsService } from '../../src/modules/engine/bindings.service';
import { PublishService } from '../../src/modules/engine/publish.service';
import { ValidateService } from '../../src/modules/engine/validate.service';
import { withRole } from '../../src/modules/tables/ddl/ddl-executor';
import { TablesService } from '../../src/modules/tables/tables.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, makeForm, makeModule, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { dataSchemaOf } from '../support/physical';
import { SEED } from '../support/tokens';

jest.setTimeout(120_000);

const obj: TypeSchema = { type: 'object', 'x-wb-type': 'object', properties: {} };
const checkOut: TypeSchema = {
  type: 'object',
  'x-wb-type': 'object',
  properties: { ok: { type: 'boolean', 'x-wb-type': 'boolean' }, message: { type: 'string', 'x-wb-type': 'text' } },
  required: ['ok'],
};

describe('[platform] table, binding and publish helpers inside one withDdl transaction', () => {
  let t: TestApp;
  let db: DbService;
  let tables: TablesService;
  let bindings: BindingsService;
  let publish: PublishService;
  let validation: ValidateService;
  let ws: string;
  let moduleId: string;
  let ctx: TenantContext;
  let n = 0;
  const key = (base: string): string => `${base}_${++n}`;

  beforeAll(async () => {
    t = await createTestApp();
    db = t.app.get(DbService);
    tables = t.app.get(TablesService);
    bindings = t.app.get(BindingsService);
    publish = t.app.get(PublishService);
    validation = t.app.get(ValidateService);
    ws = (await makeWorkspace('alice')).id;
    moduleId = (await makeModule(ws, 'alice', 'cfg_intx')).id;
    ctx = { workspaceId: ws, actor: { kind: 'user', userId: SEED.users.alice, roles: [], attributes: {} }, requestId: 'req-cfg-intx' };
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  /** A draft workflow (two states, one transition, optionally guarded by a check) that can be published. */
  const draft = async (checks: unknown[] = [], formId?: string): Promise<string> => {
    const wf = (await as('alice').post(`/v1/workspaces/${ws}/workflows`).send({ key: key('wf'), name: 'Pickup' })).body as { id: string; versions: { id: string; status: string }[] };
    const versionId = (wf.versions.find((v) => v.status === 'draft') ?? wf.versions[0]).id;
    const graph = (await as('alice').get(`/v1/workflow-versions/${versionId}`)).body as { states: { id: string }[] };
    for (const s of graph.states) expect((await as('alice').delete(`/v1/states/${s.id}`)).status).toBe(204);
    for (const [k, kind] of [['open', 'initial'], ['closed', 'final']] as const) {
      expect((await as('alice').post(`/v1/workflow-versions/${versionId}/states`).send({ key: k, name: k, kind })).status).toBe(201);
    }
    const tr = await as('alice').post(`/v1/workflow-versions/${versionId}/transitions`).send({ key: 'close', name: 'Close', fromStateKey: 'open', toStateKey: 'closed', checks, ...(formId ? { formId } : {}) });
    expect(tr.status).toBe(201);
    return versionId;
  };

  const tableCount = async (k: string): Promise<number> =>
    Number((await adminSql<{ n: string }>(`select count(*)::text n from public.data_tables where workspace_id = $1 and key = $2`, [ws, k]))[0].n);
  const physicalExists = async (k: string): Promise<boolean> =>
    (await adminSql(`select 1 from information_schema.tables where table_schema = $1 and table_name = $2`, [dataSchemaOf(ws), k])).length > 0;
  const status = async (versionId: string): Promise<string> =>
    (await adminSql<{ status: string }>(`select status from public.workflow_versions where workspace_id = $1 and id = $2`, [ws, versionId]))[0].status;
  /** The status column's choices of the table, as the catalogue stores them (`null` = none yet). */
  const statusChoices = async (tableKey: string): Promise<string[] | null> => {
    const r = (
      await adminSql<{ options: { choices?: { value: string }[] } | null }>(
        `select c.options from public.data_columns c join public.data_tables d on d.workspace_id = c.workspace_id and d.id = c.table_id
         where d.workspace_id = $1 and d.key = $2 and c.type = 'status'`,
        [ws, tableKey],
      )
    )[0];
    return r?.options?.choices ? r.options.choices.map((c) => c.value) : null;
  };

  /** Two table changes, a binding (create + update) and the publish of its workflow's draft, all on `tx`; returns the post-commit work. */
  const steps = async (tx: Parameters<Parameters<DbService['withDdl']>[2]>[0], tableKey: string): Promise<PostCommit[]> => {
    const created = await tables.createTableInTx(tx, ctx, moduleId, { key: tableKey, name: 'Pickup' });
    const altered = await tables.alterTableInTx(tx, ctx, created.id, { name: 'Pickup renamed' });
    const bound = await bindings.createInTx(tx, ctx, created.id, { workflowKey: key('bound_wf'), workflowName: 'Bound', statusColumn: { key: 'stage', label: 'Stage' }, startPolicy: 'manual', restartPolicy: 'never' });
    const updated = await bindings.updateInTx(tx, ctx, bound.binding.id, { restartPolicy: 'never' });
    const versionId = await withRole(tx, 'wb_app', async () => (await sql<{ id: string }>`select id from public.workflow_versions where workspace_id = ${ws}::uuid and workflow_id = ${bound.binding.workflowId}::uuid and status = 'draft'`.execute(tx)).rows[0].id);
    const published = await publish.publishInTx(tx, ctx, versionId);
    expect(published.version.status).toBe('published');
    return [...created.post, ...altered.post, ...bound.post, ...updated.post, ...published.post];
  };

  it('two table changes and a publish inside one withDdl commit together, and roll back together when the last throws', async () => {
    const ran: string[] = [];
    const marker = (name: string): PostCommit => ({ name, run: async () => void ran.push(name) });

    // rolled back: the last step throws after both table changes, the binding and the publish
    const k1 = key('pickup_a');
    const rolled: PostCommit[] = [];
    await expect(
      db.withDdl(ctx, null, async (tx) => {
        rolled.push(...(await steps(tx, k1)), marker('rolled-back'));
        throw new Error('last step failed');
      }),
    ).rejects.toThrow('last step failed');
    expect(await tableCount(k1)).toBe(0);
    expect(await physicalExists(k1)).toBe(false);
    expect(await statusChoices(k1)).toBeNull();
    expect(ran).toEqual([]); // the post-commit work of a rolled-back transaction is never run
    expect(rolled.map((p) => p.name)).toContain('publish.sync_status_column');

    // committed together
    const k2 = key('pickup_b');
    const post = await db.withDdl(ctx, null, async (tx) => [...(await steps(tx, k2)), marker('committed')]);
    expect(await tableCount(k2)).toBe(1);
    expect(await physicalExists(k2)).toBe(true);
    expect((await adminSql<{ name: string }>(`select name from public.data_tables where workspace_id = $1 and key = $2`, [ws, k2]))[0].name).toBe('Pickup renamed');
    expect(post.map((p) => p.name)).toContain('publish.sync_status_column');
    expect(await statusChoices(k2)).toBeNull(); // the sync has not run yet: the column has no options
    expect(ran).toEqual([]);
    expect((await runPostCommit(post)).every((r) => r.ok)).toBe(true);
    expect(ran).toEqual(['committed']);
    expect((await statusChoices(k2))?.length).toBeGreaterThan(0); // synced after the commit
  });

  describe('pins of publishInTx', () => {
    /** A published function (a check that always passes) and a draft workflow whose transition calls it. */
    const fixture = async (): Promise<{ versionId: string; functionId: string; fnVersionId: string }> => {
      const f = (await as('alice').post(`/v1/workspaces/${ws}/functions`).send({ key: key('fn_ok'), name: 'ok' })).body as { id: string };
      const d = (await as('alice').post(`/v1/functions/${f.id}/draft`)).body as { id: string };
      expect((await as('alice').put(`/v1/function-versions/${d.id}`).send({ inputSchema: obj, outputSchema: checkOut, code: '(i) => ({ ok: true })', tests: [{ name: 't', input: {}, expect: { ok: true } }] })).status).toBe(200);
      expect((await as('alice').post(`/v1/function-versions/${d.id}/publish`)).status).toBe(200);
      const check = { key: 'ok', label: 'Ok', function: { functionId: f.id, versionId: null, bindings: [] }, message: 'no', severity: 'block' };
      return { versionId: await draft([check]), functionId: f.id, fnVersionId: d.id };
    };

    it('a pinned function version that is not a published version of that function is refused, and nothing is published', async () => {
      const a = await fixture();
      const b = await fixture();
      for (const bad of [b.fnVersionId, '00000000-0000-4000-8000-000000000000']) {
        await expect(db.withDdl(ctx, null, (tx) => publish.publishInTx(tx, ctx, a.versionId, { functions: new Map([[a.functionId, bad]]) }))).rejects.toMatchObject({ code: 'invalid_definition' });
      }
      expect(await status(a.versionId)).toBe('draft');
    });

    it('a pinned form version of another form is refused, a matching one is used', async () => {
      const form = await makeForm(ws, { publish: true });
      const other = await makeForm(ws, { publish: true });
      const versionId = await draft([], form.formId);
      await expect(db.withDdl(ctx, null, (tx) => publish.publishInTx(tx, ctx, versionId, { forms: new Map([[form.formId, other.versionId]]) }))).rejects.toMatchObject({ code: 'invalid_definition' });
      expect(await status(versionId)).toBe('draft');
      await db.withDdl(ctx, null, (tx) => publish.publishInTx(tx, ctx, versionId, { forms: new Map([[form.formId, form.versionId]]) }));
      const row = (await adminSql<{ v: string }>(`select form_version_id v from public.transitions where workspace_id = $1 and version_id = $2 and key = 'close'`, [ws, versionId]))[0];
      expect(row.v).toBe(form.versionId);
    });

    it('a matching pin is used', async () => {
      const a = await fixture();
      const { version } = await db.withDdl(ctx, null, (tx) => publish.publishInTx(tx, ctx, a.versionId, { functions: new Map([[a.functionId, a.fnVersionId]]) }));
      expect(version.status).toBe('published');
      const pinned = (await adminSql<{ checks: { function: { versionId: string } }[] }>(`select checks from public.transitions where workspace_id = $1 and version_id = $2 and key = 'close'`, [ws, a.versionId]))[0].checks;
      expect(pinned[0].function.versionId).toBe(a.fnVersionId);
    });
    /** A function whose first version takes anything and whose current (second) version needs an `x` the workflow's check does not bind. */
    const twoVersions = async (): Promise<{ versionId: string; functionId: string; oldVersionId: string; currentVersionId: string }> => {
      const a = await fixture();
      const d = (await as('alice').post(`/v1/functions/${a.functionId}/draft`)).body as { id: string };
      const needsX: TypeSchema = { type: 'object', 'x-wb-type': 'object', properties: { x: { type: 'string', 'x-wb-type': 'text' } }, required: ['x'] };
      expect((await as('alice').put(`/v1/function-versions/${d.id}`).send({ inputSchema: needsX, outputSchema: checkOut, code: '(i) => ({ ok: true })', tests: [{ name: 't', input: { x: 'a' }, expect: { ok: true } }] })).status).toBe(200);
      expect((await as('alice').post(`/v1/function-versions/${d.id}/publish`)).status).toBe(200);
      return { versionId: a.versionId, functionId: a.functionId, oldVersionId: a.fnVersionId, currentVersionId: d.id };
    };
    const bindingTypeProblems = async (versionId: string, pins?: { functions: Map<string, string> }): Promise<string[]> =>
      (await db.withTenant(ctx, (tx) => validation.reportInTx(tx, ctx, versionId, pins))).problems.filter((p) => p.code === 'binding_type').map((p) => p.path ?? '');

    it('validation runs against the pinned function version, not the current one', async () => {
      const a = await twoVersions();
      expect(await bindingTypeProblems(a.versionId)).toEqual(['transitions.close.checks.ok']); // the current version needs an input the check does not bind
      expect(await bindingTypeProblems(a.versionId, { functions: new Map([[a.functionId, a.oldVersionId]]) })).toEqual([]);
    });

    it('a bad pin is refused as a bad pin, before the validation report can blame the bindings', async () => {
      const a = await twoVersions();
      const err = await db.withDdl(ctx, null, (tx) => publish.publishInTx(tx, ctx, a.versionId, { functions: new Map([[a.functionId, a.oldVersionId]]) })).catch((e: { code?: string; details?: { problems?: { path?: string }[] } }) => e);
      expect(err).toMatchObject({ code: 'invalid_definition' });
      expect((err as { details?: { problems?: { path?: string }[] } }).details?.problems?.map((p) => p.path)).toEqual(['function']);
    });

    it('an archived form cannot be pinned', async () => {
      const form = await makeForm(ws, { publish: true });
      const versionId = await draft([], form.formId);
      await adminSql(`update public.forms set archived_at = now() where workspace_id = $1 and id = $2`, [ws, form.formId]);
      const err = await db.withDdl(ctx, null, (tx) => publish.publishInTx(tx, ctx, versionId, { forms: new Map([[form.formId, form.versionId]]) })).catch((e: unknown) => e);
      expect(err).toMatchObject({ code: 'invalid_definition' });
      expect((err as { details?: { problems?: { path?: string }[] } }).details?.problems?.map((p) => p.path)).toEqual(['form']);
      expect(await status(versionId)).toBe('draft');
    });
  });
});
