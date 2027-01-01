// The column and binding `…InTx` helpers inside a caller-owned `withDdl` transaction: they take the table's lock themselves
// (and load what they work on only after it), commit and roll back with the caller, and the public binding save refuses a
// start-check read set that changed after its permission check.
import type { CommitEffect, TypeSchema } from '@wb/types';
import type { PostCommit } from '../../src/common/post-commit';
import { runPostCommit } from '../../src/common/post-commit';
import type { TenantContext } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { AccessService } from '../../src/modules/access/access.service';
import { BindingsService } from '../../src/modules/engine/bindings.service';
import { PublishService } from '../../src/modules/engine/publish.service';
import { TablesService } from '../../src/modules/tables/tables.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeModule, makeTable, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { SEED } from '../support/tokens';

jest.setTimeout(180_000);

type Tx = Parameters<Parameters<DbService['withDdl']>[2]>[0];

const obj: TypeSchema = { type: 'object', 'x-wb-type': 'object', properties: {} };
const checkOut: TypeSchema = {
  type: 'object',
  'x-wb-type': 'object',
  properties: { ok: { type: 'boolean', 'x-wb-type': 'boolean' }, message: { type: 'string', 'x-wb-type': 'text' } },
  required: ['ok'],
};

describe('[platform] column and binding helpers inside one withDdl transaction', () => {
  let t: TestApp;
  let db: DbService;
  let tables: TablesService;
  let bindings: BindingsService;
  let publish: PublishService;
  let access: AccessService;
  let ws: string;
  let ctx: TenantContext;
  let n = 0;
  const key = (base: string): string => `${base}_${++n}`;

  beforeAll(async () => {
    t = await createTestApp();
    db = t.app.get(DbService);
    tables = t.app.get(TablesService);
    bindings = t.app.get(BindingsService);
    publish = t.app.get(PublishService);
    access = t.app.get(AccessService);
    ws = (await makeWorkspace('alice')).id;
    ctx = { workspaceId: ws, actor: { kind: 'user', userId: SEED.users.alice, roles: ['owner'], attributes: {} }, requestId: 'req-cfg-intx-cols' };
    await adminSql(`insert into ledger_buckets (workspace_id, key, label) values ($1,'available','Available')`, [ws]);
    await adminSql(`insert into ledger_accounts (workspace_id, key, label) values ($1,'cust','Cust'),($1,'shop','Shop')`, [ws]);
  });
  afterAll(async () => {
    jest.restoreAllMocks();
    await dropCreatedWorkspaces();
    await t?.close();
  });

  /** A table with a text, a select and a second text column. */
  const fresh = async (): Promise<{ tableId: string; tableKey: string; label: string; size: string; code: string }> => {
    const tableKey = key('cfg_t');
    const tbl = await makeTable(ws, 'alice', tableKey, [colReq('text', { key: 'label' }), colReq('single_select', { key: 'size' }), colReq('text', { key: 'code' })]);
    const id = (k: string): string => tbl.columns.find((c) => c.key === k)!.id;
    return { tableId: tbl.id, tableKey, label: id('label'), size: id('size'), code: id('code') };
  };

  const waitingOnAdvisoryLock = async (): Promise<void> => {
    for (let i = 0; i < 60; i++) {
      if ((await adminSql(`select 1 from pg_locks where locktype = 'advisory' and not granted`)).length > 0) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('the second transaction never waited for the table lock');
  };

  /**
   * `holder` runs in a transaction that holds the table's lock open; `waiter` starts in a second one under no lock key and must
   * block on that lock. Returns the waiter's error (null when it succeeded), once the holder has committed.
   */
  const race = async (tableId: string, holder: (tx: Tx) => Promise<unknown>, waiter: (tx: Tx) => Promise<unknown>): Promise<{ code?: string } | null> => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let held!: () => void;
    const holding = new Promise<void>((r) => (held = r));
    const first = db.withDdl(ctx, tableId, async (tx) => {
      await holder(tx);
      held();
      await gate;
    });
    first.catch(() => undefined);
    await holding;
    const second = db.withDdl(ctx, null, (tx) => waiter(tx)).then(() => null, (e: { code?: string }) => e);
    try {
      await waitingOnAdvisoryLock();
    } finally {
      release();
    }
    await first;
    return second;
  };

  describe('the lock comes before the column is loaded', () => {
    const cases: [string, (c: Awaited<ReturnType<typeof fresh>>, tx: Tx) => Promise<unknown>][] = [
      ['updateColumnInTx', (c, tx) => tables.updateColumnInTx(tx, ctx, c.label, { label: 'Renamed' })],
      ['deleteColumnInTx', (c, tx) => tables.deleteColumnInTx(tx, ctx, c.label)],
      ['setColumnOptionsInTx', (c, tx) => tables.setColumnOptionsInTx(tx, ctx, c.size, { choices: [{ value: 'x', label: 'X' }] })],
      ['setRequiredInTx', (c, tx) => tables.setRequiredInTx(tx, ctx, c.label, { value: true })],
      ['setUniqueInTx', (c, tx) => tables.setUniqueInTx(tx, ctx, c.label, { value: true })],
    ];
    it.each(cases)('%s waits for a transaction that deletes the column and then answers not_found, never running DDL on the old name', async (name, run) => {
      const c = await fresh();
      const col = name === 'setColumnOptionsInTx' ? c.size : c.label;
      const err = await race(c.tableId, (tx) => tables.deleteColumnInTx(tx, ctx, col), (tx) => run(c, tx));
      expect(err).toMatchObject({ code: 'not_found' });
    });
  });

  describe('the binding helpers take the table lock themselves', () => {
    const request = (): Parameters<BindingsService['createInTx']>[3] => ({ workflowKey: key('lock_wf'), workflowName: 'Lock', statusColumn: { key: 'stage', label: 'Stage' }, startPolicy: 'manual', restartPolicy: 'never' });
    it('createInTx waits for another transaction holding the table', async () => {
      const c = await fresh();
      const err = await race(c.tableId, async () => undefined, (tx) => bindings.createInTx(tx, ctx, c.tableId, request()));
      expect(err).toBeNull();
    });
    it('updateInTx waits for another transaction holding the table', async () => {
      const c = await fresh();
      const binding = await db.withDdl(ctx, c.tableId, async (tx) => (await bindings.createInTx(tx, ctx, c.tableId, request())).binding);
      const err = await race(c.tableId, async () => undefined, (tx) => bindings.updateInTx(tx, ctx, binding.id, { restartPolicy: 'never' }));
      expect(err).toBeNull();
    });
  });

  describe('a start-check read set that changed after the manage check', () => {
    /** A function whose check reads a lookup table (as a start check of a binding). */
    const startCheck = async (lookupKey: string) => {
      const f = (await as('alice').post(`/v1/workspaces/${ws}/functions`).send({ key: key('fn_open'), name: 'open' })).body as { id: string };
      const d = (await as('alice').post(`/v1/functions/${f.id}/draft`)).body as { id: string };
      expect((await as('alice').put(`/v1/function-versions/${d.id}`).send({ inputSchema: obj, outputSchema: checkOut, code: '(i) => ({ ok: true })', tests: [{ name: 't', input: {}, expect: { ok: true } }] })).status).toBe(200);
      expect((await as('alice').post(`/v1/function-versions/${d.id}/publish`)).status).toBe(200);
      return { key: 'open', label: 'Open', function: { functionId: f.id, versionId: null, bindings: [{ name: 'open', kind: 'query' as const, table: lookupKey }] }, message: 'no', severity: 'block' as const };
    };
    /** Archives the lookup table once the manage check on it has passed (between the check and the save's transaction). */
    const archiveAfterCheck = (lookupId: string): void => {
      const real = access.effectiveAccess.bind(access);
      jest.spyOn(access, 'effectiveAccess').mockImplementationOnce(async (...a: Parameters<AccessService['effectiveAccess']>) => {
        const r = await real(...a);
        await adminSql(`update public.data_tables set archived_at = now() where workspace_id = $1 and id = $2`, [ws, lookupId]);
        return r;
      });
    };
    const request = (checks: unknown[]): Parameters<BindingsService['create']>[2] =>
      ({ workflowKey: key('conf_wf'), workflowName: 'Conflict', statusColumn: { key: 'stage', label: 'Stage' }, startPolicy: 'manual', restartPolicy: 'never', startChecks: checks }) as never;

    it('create answers 409 conflict about the binding save, and saves nothing', async () => {
      const lookup = await makeTable(ws, 'alice', key('lookup'), [colReq('text', { key: 'code' })]);
      const target = await fresh();
      const check = await startCheck(lookup.key);
      archiveAfterCheck(lookup.id);
      await expect(bindings.create(ctx, target.tableId, request([check]))).rejects.toMatchObject({ code: 'conflict', message: expect.stringContaining('binding was being saved') });
      expect((await adminSql(`select 1 from public.table_workflows where workspace_id = $1 and table_id = $2`, [ws, target.tableId])).length).toBe(0);
    });
    it('update answers 409 conflict about the binding save', async () => {
      const lookup = await makeTable(ws, 'alice', key('lookup'), [colReq('text', { key: 'code' })]);
      const target = await fresh();
      const binding = await bindings.create(ctx, target.tableId, request([]));
      const check = await startCheck(lookup.key);
      archiveAfterCheck(lookup.id);
      await expect(bindings.update(ctx, binding.id, { startChecks: [check] } as never)).rejects.toMatchObject({ code: 'conflict', message: expect.stringContaining('binding was being saved') });
    });
  });

  describe('commit and roll back with the caller', () => {
    const auditCount = async (action: string): Promise<number> => Number((await adminSql<{ n: string }>(`select count(*)::text n from audit_log where workspace_id = $1 and action = $2`, [ws, action]))[0].n);
    /** Runs `act` in a transaction that throws (nothing may change), then in one that commits (it must). */
    const both = async (action: string, act: (tx: Tx) => Promise<unknown>, applied: () => Promise<boolean>): Promise<void> => {
      const before = await auditCount(action);
      expect(await applied()).toBe(false);
      await expect(
        db.withDdl(ctx, null, async (tx) => {
          await act(tx);
          throw new Error('rolled back on purpose');
        }),
      ).rejects.toThrow('rolled back on purpose');
      expect(await applied()).toBe(false);
      expect(await auditCount(action)).toBe(before);
      await db.withDdl(ctx, null, (tx) => act(tx));
      expect(await applied()).toBe(true);
      expect(await auditCount(action)).toBe(before + 1);
    };
    const colRow = async (id: string): Promise<Record<string, any>> => (await adminSql<Record<string, any>>(`select * from public.data_columns where workspace_id = $1 and id = $2`, [ws, id]))[0];

    it('archiveTableInTx', async () => {
      const c = await fresh();
      await both('table.archive', (tx) => tables.archiveTableInTx(tx, ctx, c.tableId), async () => (await adminSql<{ a: string | null }>(`select archived_at a from public.data_tables where workspace_id = $1 and id = $2`, [ws, c.tableId]))[0].a !== null);
    });
    it('updateColumnInTx', async () => {
      const c = await fresh();
      await both('column.update', (tx) => tables.updateColumnInTx(tx, ctx, c.label, { label: 'Renamed' }), async () => (await colRow(c.label)).label === 'Renamed');
    });
    it('setColumnOptionsInTx', async () => {
      const c = await fresh();
      await both('column.set_options', (tx) => tables.setColumnOptionsInTx(tx, ctx, c.size, { choices: [{ value: 'x', label: 'X' }] }), async () => (await colRow(c.size)).options?.choices?.[0]?.value === 'x');
    });
    it('setRequiredInTx', async () => {
      const c = await fresh();
      await both('column.set_required', (tx) => tables.setRequiredInTx(tx, ctx, c.label, { value: true }), async () => (await colRow(c.label)).required === true);
    });
    it('setUniqueInTx', async () => {
      const c = await fresh();
      await both('column.set_unique', (tx) => tables.setUniqueInTx(tx, ctx, c.code, { value: true }), async () => (await colRow(c.code)).unique === true);
    });
    it('deleteColumnInTx', async () => {
      const c = await fresh();
      await both('column.delete', (tx) => tables.deleteColumnInTx(tx, ctx, c.code), async () => (await colRow(c.code)).deleted_at !== null);
    });

    it('publishInTx with a ledger_post effect and a read_as: workflow transition audits and defers the sync with the caller', async () => {
      const lookup = await makeTable(ws, 'alice', key('lookup'), [colReq('text', { key: 'code' })]);
      const bound = await makeTable(ws, 'alice', key('bound'), [colReq('text', { key: 'code' })]);
      const f = (await as('alice').post(`/v1/workspaces/${ws}/functions`).send({ key: key('fn_rd'), name: 'rd' })).body as { id: string };
      const d = (await as('alice').post(`/v1/functions/${f.id}/draft`)).body as { id: string };
      expect((await as('alice').put(`/v1/function-versions/${d.id}`).send({ inputSchema: obj, outputSchema: checkOut, code: '(i) => ({ ok: true })', tests: [{ name: 't', input: {}, expect: { ok: true } }] })).status).toBe(200);
      expect((await as('alice').post(`/v1/function-versions/${d.id}/publish`)).status).toBe(200);
      const wf = (await as('alice').post(`/v1/tables/${bound.id}/workflows`).send({ workflowKey: key('post_wf'), workflowName: 'Post', statusColumn: { key: 'stage', label: 'Stage' }, startPolicy: 'manual', restartPolicy: 'never' })).body as { workflowId: string };
      const full = (await as('alice').get(`/v1/workflows/${wf.workflowId}`)).body as { versions: { id: string; status: string }[] };
      const versionId = full.versions.find((v) => v.status === 'draft')!.id;
      const graph = (await as('alice').get(`/v1/workflow-versions/${versionId}`)).body as { states: { id: string }[] };
      for (const s of graph.states) expect((await as('alice').delete(`/v1/states/${s.id}`)).status).toBe(204);
      for (const s of [{ key: 'start', name: 'Start', kind: 'initial' }, { key: 'done', name: 'Done', kind: 'final' }]) {
        expect((await as('alice').post(`/v1/workflow-versions/${versionId}/states`).send(s)).status).toBe(201);
      }
      const effect = { key: 'p', kind: 'ledger_post', table: '', ledger: { lines: [{ account: 'cust', bucket: 'available', amount: '-5' }, { account: 'shop', bucket: 'available', amount: '5' }] } } as CommitEffect;
      const check = { key: 'rd', label: 'Rd', function: { functionId: f.id, versionId: null, bindings: [{ name: 'open', kind: 'query', table: lookup.key }] }, message: 'no', severity: 'block' };
      const tr = await as('alice').post(`/v1/workflow-versions/${versionId}/transitions`).send({ key: 'go', name: 'Go', fromStateKey: 'start', toStateKey: 'done', readAs: 'workflow', checks: [check], commitEffects: [effect] });
      expect([tr.status, tr.body.code]).toEqual([201, undefined]);

      const audits = async (): Promise<number> => (await auditCount('workflow.ledger_post')) * 100 + (await auditCount('workflow.read_as'));
      const before = await audits();
      let post: PostCommit[] = [];
      await expect(
        db.withDdl(ctx, null, async (tx) => {
          await publish.publishInTx(tx, ctx, versionId);
          throw new Error('rolled back on purpose');
        }),
      ).rejects.toThrow('rolled back on purpose');
      expect(await audits()).toBe(before);
      expect((await adminSql<{ status: string }>(`select status from public.workflow_versions where id = $1`, [versionId]))[0].status).toBe('draft');

      post = await db.withDdl(ctx, null, async (tx) => (await publish.publishInTx(tx, ctx, versionId)).post);
      expect(await audits()).toBe(before + 101);
      expect(post.map((p) => p.name)).toEqual(['publish.sync_status_column']);
      const statusOptions = async (): Promise<unknown> => (await adminSql<{ o: unknown }>(`select options o from public.data_columns where workspace_id = $1 and table_id = $2 and type = 'status'`, [ws, bound.id]))[0].o;
      const before0 = JSON.stringify(await statusOptions());
      expect(before0).not.toContain('choices'); // deferred: nothing ran at the commit
      expect((await runPostCommit(post)).every((r) => r.ok)).toBe(true);
      expect(JSON.stringify(await statusOptions())).toContain('choices');
    });
  });
});
