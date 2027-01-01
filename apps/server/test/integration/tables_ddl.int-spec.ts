import { ModuleRef } from '@nestjs/core';
import { type ModuleDTO, type TableDTO, uuidv7 } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import type { TenantContext } from '../../src/common/request-context';
import { DdlPool } from '../../src/db/ddl-pool';
import { JOBS_PORT } from '../../src/common/jobs/jobs.port';
import { DbService } from '../../src/db/db.service';
import type { DB } from '../../src/db/schema.generated';
import { AccessService } from '../../src/modules/access/access.service';
import { COLUMN_PHYSICAL } from '../../src/modules/tables/ddl/column-types';
import { createTableSql } from '../../src/modules/tables/ddl/ddl-builder';
import { DdlExecutor } from '../../src/modules/tables/ddl/ddl-executor';
import { quoteIdent } from '../../src/modules/tables/ddl/physical';
import { columnPhysicalOf, dataSchemaOf, namesOf, newColumnPhysicalName, newTablePhysicalName, physicalOf, relOf as storedRelOf } from '../support/physical';
import { writeDdlAudit } from '../../src/modules/tables/ddl-audit';
import { assertPermission } from '../../src/modules/tables/permission';
import { TableCatalog } from '../../src/modules/tables/table-catalog';
import { TablesService } from '../../src/modules/tables/tables.service';
import { CalcBackfillProducer } from '../../src/modules/tables/ddl/calc-backfill.consumer';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import {
  colReq,
  dropCreatedWorkspaces,
  makeModule,
  makeTable,
  makeWorkspace,
  WRITABLE_COLUMN_TYPES,
  type WritableColumnType,
} from '../support/factories';
import { FakeRowAccess } from '../support/fake-access';
import { as } from '../support/http';
import { runMaintenanceJobs, runPurgeJobs } from '../support/jobs';
import { SEED, type SeedUser } from '../support/tokens';

let t: TestApp;
// ROW_ACCESS is the FakeRowAccess delegating to the real AccessService: without grants the app behaves as bound.
const fakeAccess = new FakeRowAccess();
beforeAll(async () => {
  t = await createTestApp({ providers: [fakeAccess.provider()] });
  fakeAccess.delegateTo(t.app.get(AccessService));
});
afterEach(() => fakeAccess.reset());
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
});

const ctxOf = (user: SeedUser, workspaceId: string): TenantContext => ({
  workspaceId,
  actor: { kind: 'user', userId: SEED.users[user], roles: [], attributes: {} },
  requestId: `req-${user}`,
});

function withService<T>(fn: (db: DbService, tables: TablesService) => Promise<T>): Promise<T> {
  return fn(t.app.get(DbService), t.app.get(TablesService));
}

const currentUser = async (tx: Transaction<DB>): Promise<string> =>
  (await sql<{ u: string }>`select current_user::text u`.execute(tx)).rows[0].u;

describe('[tables] workspace schemas', () => {
  test('createWorkspaceSchema makes data_<ws> owned by wb_ddl, usable by wb_app, closed to clients', async () => {
    const ws = await makeWorkspace('alice');
    const s = dataSchemaOf(ws.id);
    expect(await adminSql(`select nspowner::regrole::text o from pg_namespace where nspname=$1`, [s])).toEqual([{ o: 'wb_ddl' }]);
    expect(
      await adminSql(
        `select has_schema_privilege('wb_app',$1,'usage') a, has_schema_privilege('authenticated',$1,'usage') b, has_schema_privilege('anon',$1,'usage') c`,
        [s],
      ),
    ).toEqual([{ a: true, b: false, c: false }]);
  });

  test('createWorkspaceSchema from a service transaction creates a missing schema', async () => {
    const ws = await makeWorkspace('alice');
    const s = dataSchemaOf(ws.id);
    await adminSql(`drop schema ${s} cascade`);
    await withService((db, tables) => db.withTenant(ctxOf('alice', ws.id), (tx) => tables.createWorkspaceSchema(tx, ws.id)));
    expect(
      await adminSql(
        `select nspowner::regrole::text o, has_schema_privilege('wb_app',nspname,'usage') a, has_schema_privilege('authenticated',nspname,'usage') b
         from pg_namespace where nspname=$1`,
        [s],
      ),
    ).toEqual([{ o: 'wb_ddl', a: true, b: false }]);
  });

  test('dropWorkspaceSchema drops the schema and its tables', async () => {
    const ws = await makeWorkspace('alice');
    const table = await makeTable(ws.id, 'alice', 'orders', []);
    expect(await adminSql(`select 1 from pg_class where oid = to_regclass($1)`, [`${await storedRelOf(adminSql, table.id)}`])).toHaveLength(1);
    await withService((db, tables) => db.withTenant(ctxOf('alice', ws.id), (tx) => tables.dropWorkspaceSchema(tx, ws.id)));
    expect(await adminSql(`select 1 from pg_namespace where nspname=$1`, [dataSchemaOf(ws.id)])).toHaveLength(0);
  });

  test('the service transaction is back on wb_app after a schema call', async () => {
    const ws = await makeWorkspace('alice');
    expect(
      await withService((db, tables) =>
        db.withTenant(ctxOf('alice', ws.id), async (tx) => {
          await tables.createWorkspaceSchema(tx, ws.id);
          return currentUser(tx);
        }),
      ),
    ).toBe('wb_app');
  });
});

describe('[tables] DdlExecutor', () => {
  test('withRole switches for the callback and restores the previous role (also when it throws)', async () => {
    const ws = await makeWorkspace('alice');
    const ddl = t.app.get(DdlExecutor);
    const seen = await withService((db) =>
      db.withDdl(ctxOf('alice', ws.id), null, async (tx) => {
        const inner = await ddl.withRole(tx, 'wb_app', () => currentUser(tx));
        const after = await currentUser(tx);
        await expect(ddl.withRole(tx, 'wb_app', async () => { throw new Error('boom'); })).rejects.toThrow('boom');
        return [inner, after, await currentUser(tx)];
      }),
    );
    expect(seen).toEqual(['wb_app', 'wb_ddl', 'wb_ddl']);
  });

  test('run refuses to execute DDL unless current_user is wb_ddl', async () => {
    const ws = await makeWorkspace('alice');
    const ddl = t.app.get(DdlExecutor);
    await expect(
      withService((db) => db.withTenant(ctxOf('alice', ws.id), (tx) => ddl.run(tx, [`create schema zz_never_created`]))),
    ).rejects.toMatchObject({ code: 'internal' });
    expect(await adminSql(`select 1 from pg_namespace where nspname='zz_never_created'`)).toHaveLength(0);
  });
});

/** A table's metadata rows only (no physical table): enough for TableCatalog. */
async function seedTableMeta(ws: string): Promise<{ tableId: string; liveId: string; deletedId: string }> {
  const moduleId = uuidv7();
  const tableId = uuidv7();
  const liveId = uuidv7();
  const deletedId = uuidv7();
  await adminSql(`insert into public.modules (workspace_id, id, key, name) values ($1, $2, 'procurement', 'Procurement')`, [ws, moduleId]);
  await adminSql(
    `insert into public.data_tables (workspace_id, id, module_id, key, name, singular_name, record_prefix, physical_name)
     values ($1, $2, $3, 'vendors', 'Vendors', 'Vendor', 'VEN', $4)`,
    [ws, tableId, moduleId, newTablePhysicalName('vendors')],
  );
  await adminSql(
    `insert into public.data_columns (workspace_id, id, table_id, key, label, type, physical_name, position, is_system)
     values ($1, $2, $3, 'row_no', 'ID', 'auto_number', 'row_no', 0, true),
            ($1, $4, $3, 'name', 'Name', 'text', $5, 1, false),
            ($1, $6, $3, 'old', 'Old', 'number', $7, 2, false)`,
    [ws, uuidv7(), tableId, liveId, newColumnPhysicalName('name'), deletedId, newColumnPhysicalName('old')],
  );
  await adminSql(`update public.data_columns set physical_name = 'd_' || replace(id::text, '-', ''), deleted_at = now(), hidden = true where workspace_id = $1 and id = $2`, [ws, deletedId]);
  return { tableId, liveId, deletedId };
}

describe('[tables] TableCatalog', () => {
  test('load returns physical names and excludes deleted columns; unknown id → not_found', async () => {
    const ws = await makeWorkspace('alice');
    const { tableId, liveId } = await seedTableMeta(ws.id);
    const catalog = t.app.get(TableCatalog);
    const meta = await withService((db) => db.withTenant(ctxOf('alice', ws.id), (tx) => catalog.load(tx, tableId)));
    expect(meta.schema).toBe(dataSchemaOf(ws.id));
    expect(meta.physicalName).toBe(await physicalOf(adminSql, tableId));
    expect(meta.rowSequence).toBe(`"${dataSchemaOf(ws.id)}"."s_${tableId.replace(/-/g, "")}"`);
    expect([...meta.columnsByKey.keys()]).toEqual(['row_no', 'name']);
    expect(meta.columnsByKey.get('name')).toMatchObject({ id: liveId, physicalName: await columnPhysicalOf(adminSql, liveId), type: 'text', isSystem: false });
    expect(meta.table).toMatchObject({ id: tableId, workspaceId: ws.id, key: 'vendors', recordPrefix: 'VEN', titleColumnId: null, archivedAt: null, workflows: [] });
    expect(meta.table.columns.map((c) => c.key)).toEqual(['row_no', 'name']);
    await expect(
      withService((db) => db.withTenant(ctxOf('alice', ws.id), (tx) => catalog.load(tx, uuidv7()))),
    ).rejects.toMatchObject({ code: 'not_found' });
  });

  test('load works inside a withDdl transaction and leaves it on wb_ddl', async () => {
    const ws = await makeWorkspace('alice');
    const { tableId } = await seedTableMeta(ws.id);
    const catalog = t.app.get(TableCatalog);
    const [key, cu] = await withService((db) =>
      db.withDdl(ctxOf('alice', ws.id), tableId, async (tx) => [(await catalog.load(tx, tableId)).table.key, await currentUser(tx)]),
    );
    expect([key, cu]).toEqual(['vendors', 'wb_ddl']);
  });

  test('another workspace cannot load the table (tenant wall) → not_found', async () => {
    const ws = await makeWorkspace('alice');
    const { tableId } = await seedTableMeta(ws.id);
    const catalog = t.app.get(TableCatalog);
    await expect(
      withService((db) => db.withTenant(ctxOf('zed', SEED.ws.globex), (tx) => catalog.load(tx, tableId))),
    ).rejects.toMatchObject({ code: 'not_found' });
  });

  test('a user in two workspaces: the tenant wall admits both, scope.workspaceId pins the caller workspace', async () => {
    const ws = await makeWorkspace('alice');
    const other = await makeWorkspace('alice');
    const { tableId, liveId } = await seedTableMeta(ws.id);
    const catalog = t.app.get(TableCatalog);
    const inOther = ctxOf('alice', other.id);
    // RLS alone: alice is a member of both, so the load from `other`'s context succeeds
    expect((await withService((db) => db.withTenant(inOther, (tx) => catalog.load(tx, tableId)))).table.id).toBe(tableId);
    await expect(
      withService((db) => db.withTenant(inOther, (tx) => catalog.load(tx, tableId, { workspaceId: other.id }))),
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(
      withService((db) => db.withTenant(inOther, (tx) => catalog.loadByColumn(tx, liveId, { workspaceId: other.id }))),
    ).rejects.toMatchObject({ code: 'not_found' });
    const own = await withService((db) => db.withTenant(ctxOf('alice', ws.id), (tx) => catalog.load(tx, tableId, { workspaceId: ws.id })));
    expect(own.table.id).toBe(tableId);
  });

  test('loadByColumn returns the table and the live column; a deleted column → not_found', async () => {
    const ws = await makeWorkspace('alice');
    const { tableId, liveId, deletedId } = await seedTableMeta(ws.id);
    const catalog = t.app.get(TableCatalog);
    const r = await withService((db) => db.withTenant(ctxOf('alice', ws.id), (tx) => catalog.loadByColumn(tx, liveId)));
    expect(r.meta.table.id).toBe(tableId);
    expect(r.column).toMatchObject({ id: liveId, key: 'name', physicalName: await columnPhysicalOf(adminSql, liveId) });
    await expect(
      withService((db) => db.withTenant(ctxOf('alice', ws.id), (tx) => catalog.loadByColumn(tx, deletedId))),
    ).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('[tables] permission and audit helpers', () => {
  test('assertPermission passes for the owner and throws missing_permission {permission} for a plain member', async () => {
    const ws = await makeWorkspace('alice', { carol: 'member' });
    await withService((db) => db.withTenant(ctxOf('alice', ws.id), (tx) => assertPermission(tx, ws.id, 'manage_tables')));
    await expect(
      withService((db) => db.withTenant(ctxOf('carol', ws.id), (tx) => assertPermission(tx, ws.id, 'manage_tables'))),
    ).rejects.toMatchObject({ code: 'missing_permission', details: { permission: 'manage_tables' } });
  });

  test('assertPermission also works inside withDdl', async () => {
    const ws = await makeWorkspace('alice');
    await withService((db) => db.withDdl(ctxOf('alice', ws.id), null, (tx) => assertPermission(tx, ws.id, 'manage_tables')));
  });

  test('writeDdlAudit writes an audit_log row in the caller transaction (also from withDdl)', async () => {
    const ws = await makeWorkspace('alice');
    const target = uuidv7();
    const ctx = ctxOf('alice', ws.id);
    await withService((db) =>
      db.withDdl(ctx, null, (tx) => writeDdlAudit(tx, ctx, { action: 'table.create', targetType: 'table', targetId: target, data: { key: 'orders' } })),
    );
    expect(
      await adminSql(`select actor_id, action, target_type, target_id, data, request_id from public.audit_log where workspace_id = $1`, [ws.id]),
    ).toEqual([{ actor_id: SEED.users.alice, action: 'table.create', target_type: 'table', target_id: target, data: { key: 'orders' }, request_id: 'req-alice' }]);
  });
});

/**
 * A table's metadata row plus its physical table (createTableSql as the superuser), optionally archived and with
 * `rows` rows. Stands in for `makeTable` until POST /v1/modules/:id/tables lands (Task 5).
 */
async function seedTable(ws: string, moduleId: string, key: string, opts: { rows?: number; archived?: boolean; position?: number } = {}): Promise<string> {
  const id = uuidv7();
  await adminSql(
    `insert into public.data_tables (workspace_id, id, module_id, key, name, physical_name, position, archived_at)
     values ($1, $2, $3, $4, $4, $5, $6, case when $7 then now() end)`,
    [ws, id, moduleId, key, newTablePhysicalName(key), opts.position ?? 0, opts.archived === true],
  );
  for (const stmt of createTableSql(await namesOf(adminSql, id), ws)) await adminSql(stmt);
  if (opts.rows) await adminSql(`insert into ${await storedRelOf(adminSql, id)} (id) select gen_random_uuid() from generate_series(1, $1)`, [opts.rows]);
  return id;
}

const listAs = async (user: SeedUser, ws: string): Promise<ModuleDTO[]> => {
  const r = await as(user).get(`/v1/workspaces/${ws}/modules`);
  expect(r.status).toBe(200);
  return r.body as ModuleDTO[];
};

describe('[tables] modules', () => {
  let ws: string;
  beforeEach(async () => {
    ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member' })).id;
  });

  test('bob creates, renames and reorders modules; positions follow the ids order', async () => {
    const a = await makeModule(ws, 'bob', 'procurement');
    const b = await makeModule(ws, 'bob', 'fleet');
    expect(a).toMatchObject({ workspaceId: ws, key: 'procurement', name: 'procurement', icon: null, color: null, description: null, tables: [] });
    expect(b.position).toBeGreaterThan(a.position);
    const renamed = await as('bob').patch(`/v1/modules/${a.id}`).send({ name: 'Procurement', icon: 'box', description: 'Buying' });
    expect(renamed.status).toBe(200);
    expect(renamed.body).toMatchObject({ id: a.id, key: 'procurement', name: 'Procurement', icon: 'box', description: 'Buying' });
    expect((await as('bob').post(`/v1/workspaces/${ws}/modules/reorder`).send({ ids: [b.id, a.id] })).status).toBe(204);
    const list = await listAs('bob', ws);
    expect(list.map((m) => m.key)).toEqual(['fleet', 'procurement']);
    expect(list.map((m) => m.position)).toEqual([0, 1]);
  });

  test('the workspace segment may be the slug', async () => {
    const slug = (await adminSql<{ slug: string }>(`select slug from public.workspaces where id = $1`, [ws]))[0].slug;
    const r = await as('bob').post(`/v1/workspaces/${slug}/modules`).send({ key: 'by_slug', name: 'By slug' });
    expect(r.status).toBe(201);
    expect(r.body.workspaceId).toBe(ws);
  });

  test('invalid and duplicate keys', async () => {
    expect((await as('bob').post(`/v1/workspaces/${ws}/modules`).send({ key: 'Bad Key', name: 'x' })).body.code).toBe('invalid_key');
    // invalid_key wins over the generic validation of the rest of the body
    const both = await as('bob').post(`/v1/workspaces/${ws}/modules`).send({ key: '1abc' });
    expect(both.status).toBe(422);
    expect(both.body.code).toBe('invalid_key');
    expect((await as('bob').post(`/v1/workspaces/${ws}/modules`).send({ key: 'ok' })).body.code).toBe('validation_failed');
    await makeModule(ws, 'bob', 'dup');
    const r = await as('bob').post(`/v1/workspaces/${ws}/modules`).send({ key: 'dup', name: 'x' });
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: 'duplicate_key', details: { constraint: 'modules_workspace_id_key_key', key: 'dup' } });
  });

  test('carol (no manage_modules) gets 403 missing_permission', async () => {
    const r = await as('carol').post(`/v1/workspaces/${ws}/modules`).send({ key: 'x', name: 'x' });
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject({ code: 'missing_permission', details: { permission: 'manage_modules' } });
    const m = await makeModule(ws, 'bob', 'mine');
    for (const res of [
      await as('carol').patch(`/v1/modules/${m.id}`).send({ name: 'y' }),
      await as('carol').post(`/v1/workspaces/${ws}/modules/reorder`).send({ ids: [m.id] }),
      await as('carol').delete(`/v1/modules/${m.id}`),
    ]) {
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('missing_permission');
    }
    // carol can still read the list
    expect((await listAs('carol', ws)).map((x) => x.key)).toEqual(['mine']);
  });

  test('a member holding manage_modules through a custom role may create modules', async () => {
    await adminSql(`insert into public.workspace_roles (workspace_id, key, name, permissions) values ($1, 'builder', 'Builder', '{manage_modules}')`, [ws]);
    await adminSql(`update public.workspace_members set role_keys = '{builder}' where workspace_id = $1 and user_id = $2`, [ws, SEED.users.carol]);
    expect((await as('carol').post(`/v1/workspaces/${ws}/modules`).send({ key: 'carols', name: 'Carol' })).status).toBe(201);
  });

  test('reorder with ids that are not exactly the workspace modules → 422 validation_failed', async () => {
    const a = await makeModule(ws, 'bob', 'a');
    const b = await makeModule(ws, 'bob', 'b');
    for (const ids of [[a.id, uuidv7()], [a.id], [a.id, b.id, a.id], [a.id, 'not-a-uuid']]) {
      const r = await as('bob').post(`/v1/workspaces/${ws}/modules/reorder`).send({ ids });
      expect(r.status).toBe(422);
      expect(r.body.code).toBe('validation_failed');
    }
    expect((await listAs('bob', ws)).map((m) => m.key)).toEqual(['a', 'b']);
  });

  test('PATCH with an unknown field → 422 validation_failed; key is immutable', async () => {
    const m = await makeModule(ws, 'bob', 'fixed');
    const r = await as('bob').patch(`/v1/modules/${m.id}`).send({ key: 'other' });
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('validation_failed');
  });

  test('deleting a module with a table (even archived) → 409 module_not_empty; an empty module → 204', async () => {
    const full = await makeModule(ws, 'bob', 'full');
    const archivedOnly = await makeModule(ws, 'bob', 'archived_only');
    const empty = await makeModule(ws, 'bob', 'empty');
    await seedTable(ws, full.id, 'orders');
    await seedTable(ws, archivedOnly.id, 'old_orders', { archived: true });
    for (const m of [full, archivedOnly]) {
      const r = await as('bob').delete(`/v1/modules/${m.id}`);
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('module_not_empty');
    }
    expect((await as('bob').delete(`/v1/modules/${empty.id}`)).status).toBe(204);
    expect((await listAs('bob', ws)).map((m) => m.key)).toEqual(['full', 'archived_only']);
    expect((await as('bob').delete(`/v1/modules/${empty.id}`)).status).toBe(404);
  });

  test('the list carries table summaries with rowCountEstimate; archived tables are left out', async () => {
    const m = await makeModule(ws, 'bob', 'ops');
    const t1 = await seedTable(ws, m.id, 'vendors', { rows: 3, position: 0 });
    const t2 = await seedTable(ws, m.id, 'orders', { position: 1 });
    await seedTable(ws, m.id, 'gone', { archived: true, position: 2 });
    const [mod] = await listAs('carol', ws);
    expect(mod.tables).toEqual([
      { id: t1, moduleId: m.id, key: 'vendors', name: 'vendors', icon: null, color: null, position: 0, rowCountEstimate: 3 },
      { id: t2, moduleId: m.id, key: 'orders', name: 'orders', icon: null, color: null, position: 1, rowCountEstimate: 0 },
    ]);
    // after ANALYZE the estimate comes from pg_class.reltuples
    await adminSql(`analyze ${await storedRelOf(adminSql, t1)}`);
    expect((await listAs('carol', ws))[0].tables[0].rowCountEstimate).toBe(3);
  });

  test('module list hides tables the member cannot view', async () => {
    const m = await makeModule(ws, 'bob', 'secret');
    const hidden = await seedTable(ws, m.id, 'payroll');
    const open = await seedTable(ws, m.id, 'staff', { position: 1 });
    fakeAccess.grant('carol', hidden, { actions: [] });
    expect((await listAs('carol', ws))[0].tables.map((x) => x.id)).toEqual([open]);
    expect((await listAs('bob', ws))[0].tables.map((x) => x.id)).toEqual([hidden, open]);
    // the module itself stays listed even when every table is hidden
    fakeAccess.grant('carol', open, { actions: [] });
    expect((await listAs('carol', ws)).map((x) => [x.key, x.tables.length])).toEqual([['secret', 0]]);
  });

  test('the view filter keeps table order across more tables than parallel access checks', async () => {
    const m = await makeModule(ws, 'bob', 'many');
    const ids: string[] = [];
    for (let i = 0; i < 9; i++) ids.push(await seedTable(ws, m.id, `t${i}`, { position: i }));
    for (const i of [1, 4, 8]) fakeAccess.grant('carol', ids[i], { actions: [] });
    expect((await listAs('carol', ws))[0].tables.map((x) => x.id)).toEqual(ids.filter((_, i) => ![1, 4, 8].includes(i)));
  });

  test('audit_log gets module.create, module.update and module.delete', async () => {
    const m = await makeModule(ws, 'bob', 'audited');
    await as('bob').patch(`/v1/modules/${m.id}`).send({ name: 'Audited' });
    await as('bob').delete(`/v1/modules/${m.id}`);
    expect(
      await adminSql(`select actor_id, action, target_type, target_id from public.audit_log where workspace_id = $1 order by id`, [ws]),
    ).toEqual([
      { actor_id: SEED.users.bob, action: 'module.create', target_type: 'module', target_id: m.id },
      { actor_id: SEED.users.bob, action: 'module.update', target_type: 'module', target_id: m.id },
      { actor_id: SEED.users.bob, action: 'module.delete', target_type: 'module', target_id: m.id },
    ]);
  });

  test('a module of another workspace the caller also belongs to is edited in its own workspace only', async () => {
    const other = (await makeWorkspace('bob')).id;
    const m = await makeModule(other, 'bob', 'elsewhere');
    // reorder of ws must not accept a module of `other`
    const mine = await makeModule(ws, 'bob', 'here');
    expect((await as('bob').post(`/v1/workspaces/${ws}/modules/reorder`).send({ ids: [mine.id, m.id] })).status).toBe(422);
    expect((await listAs('bob', ws)).map((x) => x.key)).toEqual(['here']);
    expect((await listAs('bob', other)).map((x) => x.key)).toEqual(['elsewhere']);
  });
});

/**
 * A live text column on a generated table: its metadata row plus the physical column (as the superuser). Stands in for
 * `POST /v1/tables/:id/columns` until Task 6.
 */
async function seedTextColumn(ws: string, tableId: string, key: string): Promise<string> {
  const id = uuidv7();
  await adminSql(
    `insert into public.data_columns (workspace_id, id, table_id, key, label, type, physical_name, position)
     values ($1, $2, $3, $4, $4, 'text', $5, 10)`,
    [ws, id, tableId, key, newColumnPhysicalName(key)],
  );
  await adminSql(`alter table ${await storedRelOf(adminSql, tableId)} add column ${quoteIdent(newColumnPhysicalName(key))} text`);
  return id;
}

describe('[tables] createTable and the generated shape (§2.4)', () => {
  let ws: string;
  beforeEach(async () => {
    ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member' })).id;
  });

  test('creates data_<ws>.t_<id> with the system and Inflow columns', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', []);
    const cols = await adminSql<{ column_name: string; data_type: string }>(
      `select column_name, data_type from information_schema.columns where table_schema=$1 and table_name=$2 order by ordinal_position`,
      [dataSchemaOf(ws), await physicalOf(adminSql, tbl.id)],
    );
    expect(cols.map((c) => c.column_name)).toEqual([
      'id', 'row_no', 'created_at', 'created_by', 'updated_at', 'updated_by', 'version', 'archived_at', 'search_text',
      '_external_key', '_source_id', '_row_hash', '_last_seen_sync_run',
    ]);
    expect(Object.fromEntries(cols.map((c) => [c.column_name, c.data_type]))).toMatchObject({
      id: 'uuid', row_no: 'bigint', created_at: 'timestamp with time zone', version: 'integer', search_text: 'text',
    });
    expect(
      await adminSql(`select c.relowner::regrole::text o from pg_class c where c.oid = to_regclass($1)`, [`${await storedRelOf(adminSql, tbl.id)}`]),
    ).toEqual([{ o: 'wb_ddl' }]);
  });

  test('the key is the physical name: data_<workspace key>.orders with a column amount', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('number', { key: 'amount' })]);
    const [{ key }] = await adminSql<{ key: string }>(`select key from public.workspaces where id = $1`, [ws]);
    expect(dataSchemaOf(ws)).toBe('data_' + key);
    expect(await adminSql(`select to_regclass($1) is not null as present`, [`${dataSchemaOf(ws)}.orders`])).toEqual([{ present: true }]);
    expect(await adminSql(`select physical_name from public.data_tables where id = $1`, [tbl.id])).toEqual([{ physical_name: 'orders' }]);
    const cols = await adminSql<{ column_name: string }>(
      `select column_name from information_schema.columns where table_schema = $1 and table_name = 'orders'`,
      [dataSchemaOf(ws)],
    );
    expect(cols.map((c) => c.column_name)).toContain('amount');
    expect(await adminSql(`select physical_name from public.data_columns where table_id = $1 and key = 'amount'`, [tbl.id])).toEqual([{ physical_name: 'amount' }]);
  });

  test('TableDTO lists the five system columns and recordPrefix ORD', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', []);
    expect(tbl.columns.map((c) => [c.key, c.type, c.isSystem])).toEqual([
      ['row_no', 'auto_number', true],
      ['created_at', 'created_at', true],
      ['updated_at', 'updated_at', true],
      ['created_by', 'created_by', true],
      ['updated_by', 'updated_by', true],
    ]);
    expect(tbl).toMatchObject({ workspaceId: ws, key: 'orders', name: 'orders', singularName: 'orders', recordPrefix: 'ORD', titleColumnId: null, archivedAt: null, ddlInProgress: false, workflows: [], settings: {} });
    // physical names stay server-side
    for (const c of tbl.columns) expect(c).not.toHaveProperty('physicalName');
    expect(
      await adminSql(`select key, physical_name, is_system, index_status from public.data_columns where table_id = $1 order by position`, [tbl.id]),
    ).toEqual(
      ['row_no', 'created_at', 'updated_at', 'created_by', 'updated_by'].map((k) => ({ key: k, physical_name: k, is_system: true, index_status: 'ready' })),
    );
    expect(await adminSql(`select physical_name, created_by from public.data_tables where id = $1`, [tbl.id])).toEqual([
      { physical_name: await physicalOf(adminSql, tbl.id), created_by: SEED.users.bob },
    ]);
    expect(await adminSql(`select to_regclass($1) is not null as present`, [await storedRelOf(adminSql, tbl.id)])).toEqual([{ present: true }]);
  });

  test('recordPrefix: the given one wins; the default takes the first three letters of the key', async () => {
    const m = await makeModule(ws, 'bob', 'prefixes');
    const given = await as('bob').post(`/v1/modules/${m.id}/tables`).send({ key: 'vendors', name: 'Vendors', singularName: 'Vendor', recordPrefix: 'VND' });
    expect(given.status).toBe(201);
    expect(given.body).toMatchObject({ recordPrefix: 'VND', singularName: 'Vendor', moduleId: m.id });
    const underscored = await as('bob').post(`/v1/modules/${m.id}/tables`).send({ key: 'p_o_items', name: 'PO items' });
    expect(underscored.body.recordPrefix).toBe('POI');
    const short = await as('bob').post(`/v1/modules/${m.id}/tables`).send({ key: 'x1', name: 'X' });
    expect(short.body.recordPrefix).toBe('X');
    // positions follow creation order within the module
    expect([given.body.position, underscored.body.position, short.body.position]).toEqual([0, 1, 2]);
  });

  test('a default id is UUIDv7', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', []);
    const [row] = await adminSql<{ id: string; row_no: string; version: number }>(
      `insert into ${await storedRelOf(adminSql, tbl.id)} default values returning id, row_no, version`,
    );
    expect(row.id[14]).toBe('7');
    expect(['8', '9', 'a', 'b']).toContain(row.id[19]);
    expect([row.row_no, row.version]).toEqual(['1', 1]);
  });

  test('system indexes, the row_no sequence and both row triggers are in place', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', []);
    const hex = tbl.id.replace(/-/g, '');
    const rel = `${await storedRelOf(adminSql, tbl.id)}`;
    const idx = await adminSql<{ n: string; d: string }>(
      `select c.relname n, pg_get_indexdef(i.indexrelid) d from pg_index i join pg_class c on c.oid = i.indexrelid where i.indrelid = $1::regclass order by 1`,
      [rel],
    );
    for (const col of ['created_at', 'updated_at', 'created_by', 'updated_by']) {
      const found = idx.find((x) => x.n === `ix_${hex}_${col}`);
      expect(found?.d).toContain(`USING btree (${col}, id)`);
    }
    expect(idx.map((x) => x.n)).toEqual(expect.arrayContaining([`ux_${hex}_row_no`, `ux_${hex}_ext`, `ix_${hex}_search`]));
    expect(await adminSql(`select 1 from pg_class where oid = to_regclass($1) and relkind = 'S'`, [`${dataSchemaOf(ws)}.s_${hex}`])).toHaveLength(1);
    // tgargs: each trigger argument NUL-terminated; both triggers take the one config argument
    const trg = await adminSql<{ tgname: string; cfg: unknown }>(
      `select tgname, convert_from(substring(tgargs from 1 for length(tgargs) - 1), 'UTF8')::jsonb cfg
       from pg_trigger where tgrelid = $1::regclass and not tgisinternal order by tgname`,
      [rel],
    );
    expect(trg.map((x) => x.tgname)).toEqual(['wb_row_after', 'wb_row_before']);
    for (const x of trg) expect(x.cfg).toEqual({ ws, table: tbl.id, search: [], keys: {} });
  });

  test('GET /v1/tables/:id: members read it; a table the member cannot view → 404; hidden columns are left out', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', []);
    const r = await as('carol').get(`/v1/tables/${tbl.id}`);
    expect(r.status).toBe(200);
    expect((r.body as TableDTO).columns.map((c) => c.key)).toEqual(['row_no', 'created_at', 'updated_at', 'created_by', 'updated_by']);
    fakeAccess.grant('carol', tbl.id, { columns: { created_by: 'hidden' } });
    expect((await as('carol').get(`/v1/tables/${tbl.id}`)).body.columns.map((c: { key: string }) => c.key)).not.toContain('created_by');
    fakeAccess.grant('carol', tbl.id, { actions: [] });
    const denied = await as('carol').get(`/v1/tables/${tbl.id}`);
    expect(denied.status).toBe(404);
    expect(denied.body.code).toBe('not_found');
    expect((await as('bob').get(`/v1/tables/${uuidv7()}`)).status).toBe(404);
  });

  test('alterTable renames and sets titleColumnId to a text column; an archived table refuses PATCH with table_archived', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', []);
    const nameCol = await seedTextColumn(ws, tbl.id, 'name');
    const r = await as('bob').patch(`/v1/tables/${tbl.id}`).send({ name: 'Orders', singularName: 'Order', icon: 'cart', titleColumnId: nameCol, settings: { createFormId: 'f1' } });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ id: tbl.id, key: 'orders', name: 'Orders', singularName: 'Order', icon: 'cart', titleColumnId: nameCol, settings: { createFormId: 'f1' } });
    expect((await as('bob').patch(`/v1/tables/${tbl.id}`).send({ titleColumnId: null })).body.titleColumnId).toBeNull();

    // a column of another table, a deleted or unknown column → 422 unknown_column
    const other = await makeTable(ws, 'bob', 'other', []);
    const foreignCol = await seedTextColumn(ws, other.id, 'label');
    const deletedCol = await seedTextColumn(ws, tbl.id, 'gone');
    await adminSql(`update public.data_columns set physical_name = 'd_' || replace(id::text, '-', ''), deleted_at = now() where id = $1`, [deletedCol]);
    for (const id of [foreignCol, deletedCol, uuidv7(), 'not-a-uuid']) {
      const bad = await as('bob').patch(`/v1/tables/${tbl.id}`).send({ titleColumnId: id });
      expect(bad.status).toBe(422);
      expect(bad.body.code).toBe('unknown_column');
    }
    // unknown fields and key changes are refused by the strict schema
    expect((await as('bob').patch(`/v1/tables/${tbl.id}`).send({ key: 'renamed' })).body.code).toBe('validation_failed');

    const archived = await as('bob').post(`/v1/tables/${tbl.id}/archive`);
    expect(archived.status).toBe(200);
    expect(archived.body.archivedAt).not.toBeNull();
    const refused = await as('bob').patch(`/v1/tables/${tbl.id}`).send({ name: 'Nope' });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('table_archived');
    // archiving again keeps the first archive time; GET still reads an archived table
    const again = await as('bob').post(`/v1/tables/${tbl.id}/archive`);
    expect(again.status).toBe(200);
    expect(again.body.archivedAt).toBe(archived.body.archivedAt);
    expect((await as('bob').get(`/v1/tables/${tbl.id}`)).body).toMatchObject({ name: 'Orders', archivedAt: archived.body.archivedAt });
  });

  test('archived tables leave the module list', async () => {
    const m = await makeModule(ws, 'bob', 'listing');
    const tbl = await makeTable(ws, 'bob', 'orders', [], { moduleId: m.id });
    expect((await listAs('bob', ws)).find((x) => x.id === m.id)?.tables.map((x) => x.id)).toEqual([tbl.id]);
    await as('bob').post(`/v1/tables/${tbl.id}/archive`);
    expect((await listAs('bob', ws)).find((x) => x.id === m.id)?.tables).toEqual([]);
  });

  test('carol → 403 missing_permission manage_tables; key "1abc" → invalid_key; duplicate key → duplicate_key', async () => {
    const m = await makeModule(ws, 'bob', 'guarded');
    const denied = await as('carol').post(`/v1/modules/${m.id}/tables`).send({ key: 'mine', name: 'Mine' });
    expect(denied.status).toBe(403);
    expect(denied.body).toMatchObject({ code: 'missing_permission', details: { permission: 'manage_tables' } });
    const tbl = await makeTable(ws, 'bob', 'orders', [], { moduleId: m.id });
    for (const res of [
      await as('carol').patch(`/v1/tables/${tbl.id}`).send({ name: 'x' }),
      await as('carol').post(`/v1/tables/${tbl.id}/archive`),
    ]) {
      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({ code: 'missing_permission', details: { permission: 'manage_tables' } });
    }
    const badKey = await as('bob').post(`/v1/modules/${m.id}/tables`).send({ key: '1abc', name: 'x' });
    expect(badKey.status).toBe(422);
    expect(badKey.body).toMatchObject({ code: 'invalid_key', details: { key: '1abc' } });
    // keys are unique per workspace, across modules
    const m2 = await makeModule(ws, 'bob', 'elsewhere');
    const dup = await as('bob').post(`/v1/modules/${m2.id}/tables`).send({ key: 'orders', name: 'Again' });
    expect(dup.status).toBe(409);
    expect(dup.body).toMatchObject({ code: 'duplicate_key', details: { constraint: 'data_tables_workspace_id_key_key', key: 'orders' } });
    // nothing was left behind by the refused creates
    expect(await adminSql(`select key from public.data_tables where workspace_id = $1 order by key`, [ws])).toEqual([{ key: 'orders' }]);
    expect(
      await adminSql(`select count(*)::int n from pg_class c join pg_namespace s on s.oid = c.relnamespace where s.nspname = $1 and c.relkind = 'r'`, [dataSchemaOf(ws)]),
    ).toEqual([{ n: 1 }]);
  });

  test('createTable in a module of another workspace the caller belongs to → 404; unknown module → 404', async () => {
    const other = (await makeWorkspace('bob')).id;
    const foreign = await makeModule(other, 'bob', 'theirs');
    expect((await as('bob').post(`/v1/modules/${uuidv7()}/tables`).send({ key: 'x', name: 'x' })).status).toBe(404);
    // the module resolves the workspace (other), so the table lands there and not in ws
    const r = await as('bob').post(`/v1/modules/${foreign.id}/tables`).send({ key: 'x', name: 'x' });
    expect(r.status).toBe(201);
    expect(r.body.workspaceId).toBe(other);
  });

  test('a DDL failure rolls back the whole createTable: no metadata, no columns, no audit, no generated table', async () => {
    const m = await makeModule(ws, 'bob', 'atomic');
    // fails on the trigger batch, i.e. after the metadata rows, the table and its indexes were created in the transaction
    class FailingDdl extends DdlExecutor {
      override async run(tx: Transaction<DB>, stmts: readonly string[]): Promise<void> {
        if (stmts.some((x) => /create trigger/i.test(x))) throw new Error('boom');
        return super.run(tx, stmts);
      }
    }
    const tables = new TablesService(new FailingDdl(t.app.get(DdlPool)), t.app.get(DbService), t.app.get(TableCatalog), fakeAccess, t.app.get(ModuleRef), t.app.get(JOBS_PORT), undefined, t.app.get(CalcBackfillProducer));
    await expect(tables.createTable(ctxOf('bob', ws), m.id, { key: 'doomed', name: 'Doomed' })).rejects.toThrow('boom');
    expect(await adminSql(`select 1 from public.data_tables where workspace_id = $1`, [ws])).toEqual([]);
    expect(await adminSql(`select 1 from public.data_columns where workspace_id = $1`, [ws])).toEqual([]);
    expect(await adminSql(`select 1 from public.audit_log where workspace_id = $1 and action = 'table.create'`, [ws])).toEqual([]);
    expect(
      await adminSql(`select count(*)::int n from pg_class c join pg_namespace s on s.oid = c.relnamespace where s.nspname = $1 and c.relkind in ('r', 'S')`, [dataSchemaOf(ws)]),
    ).toEqual([{ n: 0 }]);
  });

  test('PATCH position must be an int4', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', []);
    for (const position of [1.5, 2 ** 31, -(2 ** 40)]) {
      const r = await as('bob').patch(`/v1/tables/${tbl.id}`).send({ position });
      expect([r.status, r.body.code]).toEqual([422, 'validation_failed']);
    }
    expect((await as('bob').patch(`/v1/tables/${tbl.id}`).send({ position: 7 })).body.position).toBe(7);
  });

  test('createTable recreates a missing workspace schema', async () => {
    await adminSql(`drop schema ${dataSchemaOf(ws)} cascade`);
    const tbl = await makeTable(ws, 'bob', 'orders', []);
    expect(await adminSql(`select nspowner::regrole::text o from pg_namespace where nspname=$1`, [dataSchemaOf(ws)])).toEqual([{ o: 'wb_ddl' }]);
    expect(tbl.columns).toHaveLength(5);
  });

  test('audit_log gets table.create with the table id in the same transaction', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', []);
    await as('bob').patch(`/v1/tables/${tbl.id}`).send({ name: 'Orders' });
    await as('bob').post(`/v1/tables/${tbl.id}/archive`);
    expect(
      await adminSql(`select actor_id, action, target_type from public.audit_log where workspace_id = $1 and target_id = $2 order by id`, [ws, tbl.id]),
    ).toEqual([
      { actor_id: SEED.users.bob, action: 'table.create', target_type: 'table' },
      { actor_id: SEED.users.bob, action: 'table.update', target_type: 'table' },
      { actor_id: SEED.users.bob, action: 'table.archive', target_type: 'table' },
    ]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Task 6: addColumn for every type, updateColumn, reorderColumns
// ---------------------------------------------------------------------------------------------------------------

const EXPECTED_PG: Record<WritableColumnType, string> = {
  text: 'text',
  long_text: 'text',
  email: 'text',
  url: 'text',
  phone: 'text',
  number: 'numeric',
  currency: 'numeric(18,2)',
  date: 'date',
  datetime: 'timestamp with time zone',
  checkbox: 'boolean',
  single_select: 'text',
  multi_select: 'text[]',
  member: 'uuid',
  link: 'uuid',
  file: 'jsonb',
  photo_checklist: 'jsonb',
  location: 'jsonb',
};

const relOf = (_ws: string, tableId: string): Promise<string> => storedRelOf(adminSql, tableId);

/** The per-type index kinds of a column, from the `ix_<col hex>_{b|trgm|gin}` names, in COLUMN_PHYSICAL order. */
async function indexKinds(ws: string, tableId: string, columnId: string): Promise<string[]> {
  const hex = columnId.replace(/-/g, '');
  const rows = await adminSql<{ n: string; d: string }>(
    `select c.relname n, pg_get_indexdef(i.indexrelid) d from pg_index i join pg_class c on c.oid = i.indexrelid
     where i.indrelid = $1::regclass and c.relname like $2`,
    [await relOf(ws, tableId), `ix\\_${hex}\\_%`],
  );
  const kinds = rows.map((r) => ({ b: 'btree', trgm: 'trgm', gin: 'gin' })[r.n.slice(`ix_${hex}_`.length)] ?? r.n);
  for (const r of rows.filter((x) => x.n.endsWith('_b'))) expect(r.d).toContain(`USING btree (${await columnPhysicalOf(adminSql, columnId)}, id)`);
  const order = ['btree', 'trgm', 'gin'];
  return kinds.sort((a, b) => order.indexOf(a) - order.indexOf(b));
}

async function pgColumn(ws: string, tableId: string, columnId: string): Promise<{ data_type: string; notnull: boolean } | undefined> {
  const [row] = await adminSql<{ data_type: string; notnull: boolean }>(
    `select format_type(atttypid, atttypmod) data_type, attnotnull as notnull from pg_attribute
     where attrelid = $1::regclass and attname = $2 and not attisdropped`,
    [await relOf(ws, tableId), await columnPhysicalOf(adminSql, columnId)],
  );
  return row;
}

async function triggerConfig(ws: string, tableId: string): Promise<{ search: string[]; keys: Record<string, string> }> {
  const [row] = await adminSql<{ cfg: { search: string[]; keys: Record<string, string> } }>(
    `select convert_from(substring(tgargs from 1 for length(tgargs) - 1), 'UTF8')::jsonb cfg
     from pg_trigger where tgrelid = $1::regclass and tgname = 'wb_row_before'`,
    [await relOf(ws, tableId)],
  );
  return row.cfg;
}

const addCol = (user: SeedUser, tableId: string, body: unknown) => as(user).post(`/v1/tables/${tableId}/columns`).send(body as object);

describe('[tables] addColumn', () => {
  let ws: string;
  beforeEach(async () => {
    ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member' })).id;
  });

  test.each(WRITABLE_COLUMN_TYPES)('%s column gets its Postgres type and indexes', async (type) => {
    const target = type === 'link' ? await makeTable(ws, 'bob', 'targets', []) : null;
    const tbl = await makeTable(ws, 'bob', `t_${type}`, [colReq(type, target ? { linkTableId: target.id } : {})]);
    const c = tbl.columns.find((x) => x.key === type)!;
    expect(c).toMatchObject({ type, label: type, isSystem: false, position: 5, required: false, unique: false, indexStatus: 'ready', deletedAt: null });
    expect(c).not.toHaveProperty('physicalName');
    expect((await pgColumn(ws, tbl.id, c.id))?.data_type).toBe(EXPECTED_PG[type]);
    expect(await indexKinds(ws, tbl.id, c.id)).toEqual(COLUMN_PHYSICAL[type].indexes);
    expect(await adminSql(`select physical_name, index_status from public.data_columns where id = $1`, [c.id])).toEqual([
      { physical_name: await columnPhysicalOf(adminSql, c.id), index_status: 'ready' },
    ]);
    expect(await pgColumn(ws, tbl.id, c.id)).toBeDefined();
  });

  test('the POST answers 201 with the ColumnDTO and audits column.add', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', []);
    const r = await addCol('bob', tbl.id, { key: 'name', label: 'Name', type: 'text', width: 240 });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ tableId: tbl.id, key: 'name', label: 'Name', type: 'text', width: 240, hidden: false, options: {}, rules: {} });
    expect(r.body).not.toHaveProperty('physicalName');
    expect(
      await adminSql(`select actor_id, action, target_type, data from public.audit_log where workspace_id = $1 and target_id = $2`, [ws, r.body.id]),
    ).toEqual([{ actor_id: SEED.users.bob, action: 'column.add', target_type: 'column', data: { tableId: tbl.id, key: 'name', type: 'text' } }]);
    // an upper-case table id in the URL is the same table: canonical ids in the DTO and the audit
    const upper = await addCol('bob', tbl.id.toUpperCase(), { key: 'code', label: 'Code', type: 'text' });
    expect([upper.status, upper.body.tableId]).toEqual([201, tbl.id]);
    expect(await adminSql(`select data->>'tableId' t from public.audit_log where target_id = $1`, [upper.body.id])).toEqual([{ t: tbl.id }]);
  });

  test('link column: FK to the target with on delete set null; target in another workspace → 422 unknown_table', async () => {
    const target = await makeTable(ws, 'bob', 'vendors', []);
    const tbl = await makeTable(ws, 'bob', 'orders', [
      colReq('link', { key: 'vendor', linkTableId: target.id }),
      colReq('link', { key: 'parent', linkTableId: target.id, linkOnDelete: 'cascade' }),
    ]);
    const vendor = tbl.columns.find((c) => c.key === 'vendor')!;
    expect(vendor).toMatchObject({ linkTableId: target.id, linkOnDelete: 'set_null' });
    const fks = await adminSql<{ conname: string; confrelid: string; confdeltype: string }>(
      `select conname, confrelid::regclass::text confrelid, confdeltype from pg_constraint where conrelid = $1::regclass and contype = 'f' order by conname`,
      [await relOf(ws, tbl.id)],
    );
    const byName = Object.fromEntries(fks.map((f) => [f.conname, f]));
    expect(byName[`fk_${vendor.id.replace(/-/g, '')}`]).toMatchObject({ confrelid: `${dataSchemaOf(ws)}.${await physicalOf(adminSql, target.id)}`, confdeltype: 'n' });
    const parent = tbl.columns.find((c) => c.key === 'parent')!;
    expect(byName[`fk_${parent.id.replace(/-/g, '')}`]).toMatchObject({ confdeltype: 'c' });

    // bob belongs to `other` too: its table is still not a valid target from ws; so are unknown and archived tables
    const other = (await makeWorkspace('bob')).id;
    const foreign = await makeTable(other, 'bob', 'foreign_tbl', []);
    const archived = await makeTable(ws, 'bob', 'old', []);
    await as('bob').post(`/v1/tables/${archived.id}/archive`);
    for (const linkTableId of [foreign.id, uuidv7(), archived.id, 'nope']) {
      const r = await addCol('bob', tbl.id, { key: 'bad_link', label: 'Bad', type: 'link', linkTableId });
      expect([r.status, r.body.code]).toEqual([422, 'unknown_table']);
    }
    // a link column needs a target; other types take none
    expect((await addCol('bob', tbl.id, { key: 'no_target', label: 'x', type: 'link' })).body.code).toBe('validation_failed');
    expect((await addCol('bob', tbl.id, { key: 'txt', label: 'x', type: 'text', linkTableId: target.id })).body.code).toBe('validation_failed');
    expect((await addCol('bob', tbl.id, { key: 'txt', label: 'x', type: 'text', linkOnDelete: 'cascade' })).body.code).toBe('validation_failed');
    expect(await adminSql(`select key from public.data_columns where table_id = $1 and not is_system order by position`, [tbl.id])).toEqual([
      { key: 'vendor' },
      { key: 'parent' },
    ]);
  });

  test('single_select options become a check constraint; inserting a value outside it fails 23514', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('single_select', { key: 'stage' }), colReq('multi_select', { key: 'tags' })]);
    const stage = await columnPhysicalOf(adminSql, tbl.columns.find((c) => c.key === 'stage')!.id);
    const tags = await columnPhysicalOf(adminSql, tbl.columns.find((c) => c.key === 'tags')!.id);
    const rel = await relOf(ws, tbl.id);
    await adminSql(`insert into ${rel} (${stage}, ${tags}) values ('a', '{a,c}')`);
    await expect(adminSql(`insert into ${rel} (${stage}) values ('z')`)).rejects.toMatchObject({ code: '23514' });
    await expect(adminSql(`insert into ${rel} (${tags}) values ('{a,z}')`)).rejects.toMatchObject({ code: '23514' });
    expect(tbl.columns.find((c) => c.key === 'stage')!.options.choices!.map((c) => c.value)).toEqual(['a', 'b', 'c']);
  });

  test('status via HTTP → 422 status_column; created_at type → 422 system_column', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', []);
    const status = await addCol('bob', tbl.id, { key: 'stage', label: 'Stage', type: 'status' });
    expect([status.status, status.body.code]).toEqual([422, 'status_column']);
    for (const type of ['created_at', 'auto_number', 'updated_by']) {
      const r = await addCol('bob', tbl.id, { key: 'sys', label: 'Sys', type });
      expect([r.status, r.body.code]).toEqual([422, 'system_column']);
    }
  });

  test('live key reuse → 409 duplicate_key; key "Name" → 422 invalid_key; single_select with no choices → 422 invalid_options', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('text', { key: 'name' })]);
    const dup = await addCol('bob', tbl.id, { key: 'name', label: 'Again', type: 'number' });
    expect(dup.status).toBe(409);
    expect(dup.body).toMatchObject({ code: 'duplicate_key', details: { key: 'name' } });
    // a fixed system column key is reserved (track A Task 1), no longer a duplicate
    const fixed = await addCol('bob', tbl.id, { key: 'row_no', label: 'Again', type: 'number' });
    expect([fixed.status, fixed.body.code]).toEqual([422, 'validation_failed']);
    const bad = await addCol('bob', tbl.id, { key: 'Name', label: 'x', type: 'text' });
    expect(bad.status).toBe(422);
    expect(bad.body).toMatchObject({ code: 'invalid_key', details: { key: 'Name' } });
    const choice = (value: string) => ({ value, label: value });
    for (const options of [
      undefined,
      { choices: [] },
      { choices: [choice('a'), choice('a')] },
      { choices: [choice('x'.repeat(101))] },
      { choices: Array.from({ length: 501 }, (_, i) => choice(`v${i}`)) },
    ]) {
      const r = await addCol('bob', tbl.id, { key: 'pick', label: 'Pick', type: 'single_select', options });
      expect([r.status, r.body.code]).toEqual([422, 'invalid_options']);
    }
    // choices belong to select types only
    expect((await addCol('bob', tbl.id, { key: 'plain', label: 'x', type: 'text', options: { choices: [choice('a')] } })).body.code).toBe('invalid_options');
    // a deleted column's key is free again
    const name = tbl.columns.find((c) => c.key === 'name')!;
    expect((await as('bob').delete(`/v1/columns/${name.id}`)).status).toBe(204);
    expect((await addCol('bob', tbl.id, { key: 'name', label: 'Name 2', type: 'number' })).status).toBe(201);
  });

  test('carol → 403 missing_permission manage_tables; an archived table → 409 table_archived; unknown table → 404', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', []);
    const denied = await addCol('carol', tbl.id, colReq('text'));
    expect(denied.status).toBe(403);
    expect(denied.body).toMatchObject({ code: 'missing_permission', details: { permission: 'manage_tables' } });
    // the type checks come after the permission check
    expect((await addCol('carol', tbl.id, { key: 'st', label: 'St', type: 'status' })).status).toBe(403);
    expect((await addCol('bob', uuidv7(), colReq('text'))).status).toBe(404);
    await as('bob').post(`/v1/tables/${tbl.id}/archive`);
    const archived = await addCol('bob', tbl.id, colReq('text'));
    expect([archived.status, archived.body.code]).toEqual([409, 'table_archived']);
  });

  test('required: not null on an empty table; a table with rows → 422 constraint_violators and nothing is added', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('text', { key: 'name', required: true }), colReq('multi_select', { key: 'tags', required: true })]);
    const name = tbl.columns.find((c) => c.key === 'name')!;
    const tags = tbl.columns.find((c) => c.key === 'tags')!;
    expect([name.required, tags.required]).toEqual([true, true]);
    expect((await pgColumn(ws, tbl.id, name.id))?.notnull).toBe(true);
    const rel = await relOf(ws, tbl.id);
    await expect(adminSql(`insert into ${rel} (${await columnPhysicalOf(adminSql, tags.id)}) values ('{}')`)).rejects.toMatchObject({ code: '23502' });
    await expect(adminSql(`insert into ${rel} (${await columnPhysicalOf(adminSql, name.id)}, ${await columnPhysicalOf(adminSql, tags.id)}) values ('x', '{}')`)).rejects.toMatchObject({ code: '23514' });
    const [row] = await adminSql<{ id: string }>(`insert into ${rel} (${await columnPhysicalOf(adminSql, name.id)}, ${await columnPhysicalOf(adminSql, tags.id)}) values ('x', '{a}') returning id`);

    const r = await addCol('bob', tbl.id, colReq('number', { key: 'amount', required: true }));
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({ code: 'constraint_violators', details: { violators: [{ rowId: row.id, value: null }] } });
    expect(await adminSql(`select 1 from public.data_columns where table_id = $1 and key = 'amount'`, [tbl.id])).toEqual([]);
    // not required: fine on a table with rows
    expect((await addCol('bob', tbl.id, colReq('number', { key: 'amount' }))).status).toBe(201);
  });

  test('unique: ux_<col> on lower(btrim(c)) for text; not allowed on multi_select, file, checkbox', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('text', { key: 'code', unique: true }), colReq('number', { key: 'seq', unique: true })]);
    const code = tbl.columns.find((c) => c.key === 'code')!;
    const seqCol = tbl.columns.find((c) => c.key === 'seq')!;
    expect(code.unique).toBe(true);
    const idx = await adminSql<{ n: string; d: string }>(
      `select c.relname n, pg_get_indexdef(i.indexrelid) d from pg_index i join pg_class c on c.oid = i.indexrelid where i.indrelid = $1::regclass and i.indisunique`,
      [await relOf(ws, tbl.id)],
    );
    const byName = Object.fromEntries(idx.map((x) => [x.n, x.d]));
    expect(byName[`ux_${code.id.replace(/-/g, '')}`]).toContain(`(lower(btrim(${await columnPhysicalOf(adminSql, code.id)})))`);
    expect(byName[`ux_${seqCol.id.replace(/-/g, '')}`]).toContain(`(${await columnPhysicalOf(adminSql, seqCol.id)})`);
    const rel = await relOf(ws, tbl.id);
    await adminSql(`insert into ${rel} (${await columnPhysicalOf(adminSql, code.id)}) values ('Acme')`);
    await expect(adminSql(`insert into ${rel} (${await columnPhysicalOf(adminSql, code.id)}) values (' acme ')`)).rejects.toMatchObject({ code: '23505' });
    for (const type of ['multi_select', 'file', 'checkbox'] as const) {
      const r = await addCol('bob', tbl.id, colReq(type, { key: `u_${type}`, unique: true }));
      expect([r.status, r.body.code]).toEqual([422, 'invalid_options']);
    }
  });

  test('defaultValue is validated and coerced by validateCell; link, member and file take none', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', []);
    const ok = await addCol('bob', tbl.id, colReq('number', { key: 'qty', defaultValue: ' 12 ' }));
    expect([ok.status, ok.body.defaultValue]).toEqual([201, 12]);
    const pick = await addCol('bob', tbl.id, colReq('single_select', { key: 'pick', defaultValue: 'b' }));
    expect(pick.body.defaultValue).toBe('b');
    const bad = await addCol('bob', tbl.id, colReq('number', { key: 'bad', defaultValue: 'abc' }));
    expect(bad.status).toBe(422);
    expect(bad.body).toMatchObject({ code: 'invalid_values', details: { errors: { bad: expect.any(String) } } });
    const outside = await addCol('bob', tbl.id, colReq('single_select', { key: 'outside', defaultValue: 'z' }));
    expect(outside.body.code).toBe('invalid_values');
    const member = await addCol('bob', tbl.id, colReq('member', { key: 'owner', defaultValue: SEED.users.bob }));
    expect(member.body.code).toBe('invalid_values');
  });

  test('rules: a pattern that is not a valid regular expression → 422 validation_failed', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', []);
    const r = await addCol('bob', tbl.id, colReq('text', { key: 'code', rules: { pattern: '(' } }));
    expect([r.status, r.body.code]).toEqual([422, 'validation_failed']);
    const good = await addCol('bob', tbl.id, colReq('text', { key: 'code', rules: { pattern: '^[A-Z]+$', maxLength: 10 } }));
    expect(good.body.rules).toEqual({ pattern: '^[A-Z]+$', maxLength: 10 });
    // compiled like validateCell (no `u` flag): `[\w-]` is valid there, a SyntaxError under `u`
    expect((await addCol('bob', tbl.id, colReq('text', { key: 'slug', rules: { pattern: '^[\\w-]+$' } }))).status).toBe(201);
  });

  test('a searchable column is added to the trigger config', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('text', { key: 'name' }), colReq('number', { key: 'amount' })]);
    const name = await columnPhysicalOf(adminSql, tbl.columns.find((c) => c.key === 'name')!.id);
    const amount = await columnPhysicalOf(adminSql, tbl.columns.find((c) => c.key === 'amount')!.id);
    expect(await triggerConfig(ws, tbl.id)).toEqual({ ws, table: tbl.id, search: [name], keys: { [name]: 'name', [amount]: 'amount' } });
    // and the trigger uses it: search_text follows the new column
    const [row] = await adminSql<{ search_text: string }>(`insert into ${await relOf(ws, tbl.id)} (${name}) values ('Acme Corp') returning search_text`);
    expect(row.search_text).toBe('Acme Corp');
  });

  test('a DDL failure rolls back the whole addColumn: no metadata, no audit, no physical column', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', []);
    class FailingDdl extends DdlExecutor {
      override async run(tx: Transaction<DB>, stmts: readonly string[]): Promise<void> {
        if (stmts.some((x) => /create trigger/i.test(x))) throw new Error('boom');
        return super.run(tx, stmts);
      }
    }
    const tables = new TablesService(new FailingDdl(t.app.get(DdlPool)), t.app.get(DbService), t.app.get(TableCatalog), fakeAccess, t.app.get(ModuleRef), t.app.get(JOBS_PORT), undefined, t.app.get(CalcBackfillProducer));
    await expect(tables.addColumn(ctxOf('bob', ws), tbl.id, colReq('text'))).rejects.toThrow('boom');
    expect(await adminSql(`select 1 from public.data_columns where table_id = $1 and not is_system`, [tbl.id])).toEqual([]);
    expect(await adminSql(`select 1 from public.audit_log where workspace_id = $1 and action = 'column.add'`, [ws])).toEqual([]);
    expect(
      await adminSql(`select count(*)::int n from pg_attribute where attrelid = $1::regclass and attname like 'c\\_%'`, [await relOf(ws, tbl.id)]),
    ).toEqual([{ n: 0 }]);
  });

  test('addStatusColumn (D) creates a status column bound to the workflow, without options', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', []);
    const workflowId = uuidv7();
    await adminSql(`insert into public.workflows (workspace_id, id, key, name) values ($1, $2, 'approval', 'Approval')`, [ws, workflowId]);
    const ctx = ctxOf('bob', ws);
    const col = await withService((db, tables) =>
      db.withDdl(ctx, tbl.id, (tx) => tables.addStatusColumn(tx, ctx, tbl.id, { key: 'approval', label: 'Approval' }, workflowId)),
    );
    expect(col).toMatchObject({ key: 'approval', label: 'Approval', type: 'status', statusWorkflowId: workflowId, options: {}, isSystem: false });
    expect(col).not.toHaveProperty('physicalName');
    expect((await pgColumn(ws, tbl.id, col.id))?.data_type).toBe('text');
    expect(await indexKinds(ws, tbl.id, col.id)).toEqual(['btree']);
    // status is not searchable, but it is in the keys of the trigger config
    expect(await triggerConfig(ws, tbl.id)).toEqual({ ws, table: tbl.id, search: [], keys: { [await columnPhysicalOf(adminSql, col.id)]: 'approval' } });
    expect(await adminSql(`select action from public.audit_log where target_id = $1`, [col.id])).toEqual([{ action: 'column.add' }]);
    // a workflow of another workspace is refused by the metadata FK
    const other = (await makeWorkspace('bob')).id;
    const foreignWf = uuidv7();
    await adminSql(`insert into public.workflows (workspace_id, id, key, name) values ($1, $2, 'x', 'X')`, [other, foreignWf]);
    await expect(
      withService((db, tables) =>
        db.withDdl(ctx, tbl.id, (tx) => tables.addStatusColumn(tx, ctx, tbl.id, { key: 'other', label: 'Other' }, foreignWf)),
      ),
    ).rejects.toBeDefined();
  });
});

describe('[tables] updateColumn and reorderColumns', () => {
  let ws: string;
  beforeEach(async () => {
    ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member' })).id;
  });

  test('label rename changes no DDL (pg_attribute unchanged) and audits column.update', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('text', { key: 'name' })]);
    const name = tbl.columns.find((c) => c.key === 'name')!;
    const attrs = `select attname, atttypid, attnum from pg_attribute where attrelid = $1::regclass and attnum > 0 order by attnum`;
    const before = await adminSql(attrs, [await relOf(ws, tbl.id)]);
    const cfgBefore = await triggerConfig(ws, tbl.id);
    const r = await as('bob').patch(`/v1/columns/${name.id}`).send({ label: 'Vendor name', width: 300, hidden: true });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ id: name.id, key: 'name', label: 'Vendor name', width: 300, hidden: true });
    expect(r.body).not.toHaveProperty('physicalName');
    expect(await adminSql(attrs, [await relOf(ws, tbl.id)])).toEqual(before);
    expect(await triggerConfig(ws, tbl.id)).toEqual(cfgBefore);
    expect(
      await adminSql(`select action, data from public.audit_log where target_id = $1 order by id`, [name.id]),
    ).toEqual([
      { action: 'column.add', data: { tableId: tbl.id, key: 'name', type: 'text' } },
      { action: 'column.update', data: { tableId: tbl.id, changes: { label: 'Vendor name', width: 300, hidden: true } } },
    ]);
    // unknown fields (key, type) are refused by the strict schema; width must be an int4
    expect((await as('bob').patch(`/v1/columns/${name.id}`).send({ key: 'other' })).body.code).toBe('validation_failed');
    expect((await as('bob').patch(`/v1/columns/${name.id}`).send({ width: 1.5 })).body.code).toBe('validation_failed');
  });

  test('PATCH label of row_no → 422 system_column; PATCH width of row_no → 200', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', []);
    const rowNo = tbl.columns.find((c) => c.key === 'row_no')!;
    const label = await as('bob').patch(`/v1/columns/${rowNo.id}`).send({ label: 'Number' });
    expect([label.status, label.body.code]).toEqual([422, 'system_column']);
    const width = await as('bob').patch(`/v1/columns/${rowNo.id}`).send({ width: 80, hidden: false });
    expect(width.status).toBe(200);
    expect(width.body).toMatchObject({ key: 'row_no', label: 'ID', width: 80 });
  });

  test('PATCH: carol → 403; unknown or deleted column → 404; archived table → 409 table_archived', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('text', { key: 'name' }), colReq('number', { key: 'gone' })]);
    const name = tbl.columns.find((c) => c.key === 'name')!;
    const denied = await as('carol').patch(`/v1/columns/${name.id}`).send({ label: 'x' });
    expect(denied.status).toBe(403);
    expect(denied.body).toMatchObject({ code: 'missing_permission', details: { permission: 'manage_tables' } });
    expect((await as('bob').patch(`/v1/columns/${uuidv7()}`).send({ label: 'x' })).status).toBe(404);
    const gone = tbl.columns.find((c) => c.key === 'gone')!;
    await adminSql(`update public.data_columns set physical_name = 'd_' || replace(id::text, '-', ''), deleted_at = now() where id = $1`, [gone.id]);
    expect((await as('bob').patch(`/v1/columns/${gone.id}`).send({ label: 'x' })).status).toBe(404);
    await as('bob').post(`/v1/tables/${tbl.id}/archive`);
    const archived = await as('bob').patch(`/v1/columns/${name.id}`).send({ label: 'x' });
    expect([archived.status, archived.body.code]).toEqual([409, 'table_archived']);
  });

  test('reorder sets positions from the ids order (system columns included) and audits column.reorder', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('text', { key: 'name' }), colReq('number', { key: 'amount' })]);
    const ids = tbl.columns.map((c) => c.id);
    const wanted = [ids[6], ids[5], ...ids.slice(0, 5)];
    const r = await as('bob').post(`/v1/tables/${tbl.id}/columns/reorder`).send({ ids: wanted });
    expect(r.status).toBe(204);
    expect(r.text).toBe('');
    const got = (await as('bob').get(`/v1/tables/${tbl.id}`)).body as TableDTO;
    expect(got.columns.map((c) => c.id)).toEqual(wanted);
    expect(got.columns.map((c) => c.position)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(await adminSql(`select action, data from public.audit_log where workspace_id = $1 and action = 'column.reorder'`, [ws])).toEqual([
      { action: 'column.reorder', data: { tableId: tbl.id, ids: wanted } },
    ]);
    // new columns go last
    const added = await addCol('bob', tbl.id, colReq('date', { key: 'due' }));
    expect(added.body.position).toBe(7);
  });

  test('reorder with ids that are not exactly the live columns → 422 validation_failed; carol → 403', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('text', { key: 'name' })]);
    const ids = tbl.columns.map((c) => c.id);
    for (const bad of [ids.slice(1), [...ids, ids[0]], [...ids.slice(1), uuidv7()], [...ids.slice(1), 'nope']]) {
      const r = await as('bob').post(`/v1/tables/${tbl.id}/columns/reorder`).send({ ids: bad });
      expect([r.status, r.body.code]).toEqual([422, 'validation_failed']);
    }
    const denied = await as('carol').post(`/v1/tables/${tbl.id}/columns/reorder`).send({ ids });
    expect([denied.status, denied.body.code]).toEqual([403, 'missing_permission']);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Task 7: setColumnOptions, setRequired, setUnique with violators; syncStatusOptions
// ---------------------------------------------------------------------------------------------------------------

describe('[tables] options and constraints', () => {
  let ws: string;
  beforeEach(async () => {
    ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member' })).id;
  });

  const choice = (value: string, label = value.toUpperCase()) => ({ value, label });
  const putOptions = (user: SeedUser, id: string, body: unknown) => as(user).put(`/v1/columns/${id}/options`).send(body as object);
  const putRequired = (user: SeedUser, id: string, body: unknown) => as(user).put(`/v1/columns/${id}/required`).send(body as object);
  const putUnique = (user: SeedUser, id: string, body: unknown) => as(user).put(`/v1/columns/${id}/unique`).send(body as object);
  /** Inserts one row (superuser) with the given physical cells; returns its id. */
  const insertRow = async (tableId: string, cells: Record<string, unknown> = {}): Promise<string> => {
    const names = Object.keys(cells);
    const q = names.length
      ? `insert into ${await relOf(ws, tableId)} (${names.map((n) => `"${n}"`).join(', ')}) values (${names.map((_, i) => `$${i + 1}`).join(', ')}) returning id`
      : `insert into ${await relOf(ws, tableId)} default values returning id`;
    return (await adminSql<{ id: string }>(q, Object.values(cells)))[0].id;
  };
  const auditOf = (id: string) => adminSql<{ action: string; data: unknown }>(`select action, data from public.audit_log where target_id = $1 order by id`, [id]);

  async function statusColumn(tableId: string): Promise<{ id: string }> {
    const workflowId = uuidv7();
    await adminSql(`insert into public.workflows (workspace_id, id, key, name) values ($1, $2, $3, 'Approval')`, [ws, workflowId, `wf_${workflowId.slice(-8)}`]);
    const ctx = ctxOf('bob', ws);
    return withService((db, tables) =>
      db.withDdl(ctx, tableId, (tx) => tables.addStatusColumn(tx, ctx, tableId, { key: 'approval', label: 'Approval' }, workflowId)),
    );
  }

  test('removing an option in use → 409 options_in_use with value counts', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('single_select', { key: 'stage' }), colReq('multi_select', { key: 'tags' })]);
    const stage = tbl.columns.find((c) => c.key === 'stage')!;
    const tags = tbl.columns.find((c) => c.key === 'tags')!;
    await insertRow(tbl.id, { [await columnPhysicalOf(adminSql, stage.id)]: 'a', [await columnPhysicalOf(adminSql, tags.id)]: '{a,c}' });
    await insertRow(tbl.id, { [await columnPhysicalOf(adminSql, stage.id)]: 'a', [await columnPhysicalOf(adminSql, tags.id)]: '{c}' });
    const archived = await insertRow(tbl.id, { [await columnPhysicalOf(adminSql, stage.id)]: 'c' });
    await adminSql(`update ${await relOf(ws, tbl.id)} set archived_at = now() where id = $1`, [archived]);

    const r = await putOptions('bob', stage.id, { choices: [choice('b')] });
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: 'options_in_use', details: { values: [{ value: 'a', count: 2 }, { value: 'c', count: 1 }] } });
    const m = await putOptions('bob', tags.id, { choices: [choice('a'), choice('b')] });
    expect(m.status).toBe(409);
    expect(m.body).toMatchObject({ code: 'options_in_use', details: { values: [{ value: 'c', count: 2 }] } });
    // nothing changed
    expect((await as('bob').get(`/v1/tables/${tbl.id}`)).body.columns.find((c: { key: string }) => c.key === 'stage').options.choices).toHaveLength(3);
    // removing an unused option is fine
    const ok = await putOptions('bob', stage.id, { choices: [choice('a'), choice('c')] });
    expect(ok.status).toBe(200);
    expect(ok.body.options.choices.map((c: { value: string }) => c.value)).toEqual(['a', 'c']);
    await expect(insertRow(tbl.id, { [await columnPhysicalOf(adminSql, stage.id)]: 'b' })).rejects.toMatchObject({ code: '23514' });
  });

  test('adding and relabelling options updates the check constraint', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('single_select', { key: 'stage' })]);
    const stage = tbl.columns.find((c) => c.key === 'stage')!;
    await expect(insertRow(tbl.id, { [await columnPhysicalOf(adminSql, stage.id)]: 'd' })).rejects.toMatchObject({ code: '23514' });
    const choices = [choice('a', 'Alpha'), choice('b'), choice('c'), { value: 'd', label: 'Delta', color: 'green' }];
    const r = await putOptions('bob', stage.id, { choices });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ id: stage.id, options: { choices } });
    expect(r.body).not.toHaveProperty('physicalName');
    await insertRow(tbl.id, { [await columnPhysicalOf(adminSql, stage.id)]: 'd' });
    await expect(insertRow(tbl.id, { [await columnPhysicalOf(adminSql, stage.id)]: 'z' })).rejects.toMatchObject({ code: '23514' });
    expect((await auditOf(stage.id)).map((a) => a.action)).toEqual(['column.add', 'column.set_options']);
    expect((await auditOf(stage.id))[1].data).toEqual({ tableId: tbl.id, values: ['a', 'b', 'c', 'd'] });
  });

  test('options: the choice rules of addColumn apply; non-select columns → invalid_options; carol → 403', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('single_select', { key: 'stage' }), colReq('text', { key: 'name' })]);
    const stage = tbl.columns.find((c) => c.key === 'stage')!;
    for (const choices of [[], [choice('a'), choice('a')], [choice('x'.repeat(101))], Array.from({ length: 501 }, (_, i) => choice(`v${i}`))]) {
      const r = await putOptions('bob', stage.id, { choices });
      expect([r.status, r.body.code]).toEqual([422, 'invalid_options']);
    }
    const name = tbl.columns.find((c) => c.key === 'name')!;
    expect((await putOptions('bob', name.id, { choices: [choice('a')] })).body.code).toBe('invalid_options');
    const rowNo = tbl.columns.find((c) => c.key === 'row_no')!;
    expect((await putOptions('bob', rowNo.id, { choices: [choice('a')] })).body.code).toBe('system_column');
    expect((await putOptions('bob', stage.id, { choices: [choice('a')], extra: 1 })).body.code).toBe('validation_failed');
    const denied = await putOptions('carol', stage.id, { choices: [choice('a')] });
    expect([denied.status, denied.body.code]).toEqual([403, 'missing_permission']);
    expect((await putOptions('bob', uuidv7(), { choices: [choice('a')] })).status).toBe(404);
  });

  test('options: removing the value of the default → 422 invalid_options', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('single_select', { key: 'stage', defaultValue: 'b' })]);
    const stage = tbl.columns.find((c) => c.key === 'stage')!;
    const r = await putOptions('bob', stage.id, { choices: [choice('a')] });
    expect([r.status, r.body.code]).toEqual([422, 'invalid_options']);
  });

  test('options on a status column → status_column; syncStatusOptions replaces options and the check without the in-use refusal', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', []);
    const status = await statusColumn(tbl.id);
    const r = await putOptions('bob', status.id, { choices: [choice('draft')] });
    expect([r.status, r.body.code]).toEqual([422, 'status_column']);

    const ctx = ctxOf('bob', ws);
    const sync = (states: { value: string; label: string; color?: string }[]) =>
      withService((db, tables) => db.withDdl(ctx, tbl.id, (tx) => tables.syncStatusOptions(tx, ctx, status.id, states)));
    await sync([choice('draft', 'Draft'), { value: 'done', label: 'Done', color: 'green' }]);
    const col = (await as('bob').get(`/v1/tables/${tbl.id}`)).body.columns.find((c: { id: string }) => c.id === status.id);
    expect(col.options).toEqual({ choices: [{ value: 'draft', label: 'Draft' }, { value: 'done', label: 'Done', color: 'green' }] });
    const old = await insertRow(tbl.id, { [await columnPhysicalOf(adminSql, status.id)]: 'draft' });
    await expect(insertRow(tbl.id, { [await columnPhysicalOf(adminSql, status.id)]: 'nope' })).rejects.toMatchObject({ code: '23514' });

    // 'draft' is still on a row; the sync removes it anyway (D's publish moves such rows)
    await sync([choice('review', 'Review'), choice('done', 'Done')]);
    await insertRow(tbl.id, { [await columnPhysicalOf(adminSql, status.id)]: 'review' });
    await expect(insertRow(tbl.id, { [await columnPhysicalOf(adminSql, status.id)]: 'draft' })).rejects.toMatchObject({ code: '23514' });
    expect(await adminSql(`select ${await columnPhysicalOf(adminSql, status.id)} v from ${await relOf(ws, tbl.id)} where id = $1`, [old])).toEqual([{ v: 'draft' }]);
    expect((await auditOf(status.id)).map((a) => a.action)).toEqual(['column.add', 'column.sync_status_options', 'column.sync_status_options']);
    // not a status column → invalid_options
    const other = (await addCol('bob', tbl.id, colReq('single_select', { key: 'stage' }))).body;
    await expect(
      withService((db, tables) => db.withDdl(ctx, tbl.id, (tx) => tables.syncStatusOptions(tx, ctx, other.id, [choice('a')]))),
    ).rejects.toMatchObject({ code: 'invalid_options' });
  });

  test('setRequired dryRun lists violators without applying', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('text', { key: 'name' })]);
    const c = tbl.columns.find((x) => x.key === 'name')!;
    await insertRow(tbl.id, { [await columnPhysicalOf(adminSql, c.id)]: 'Acme' });
    const emptyRow = await insertRow(tbl.id);
    const r = await putRequired('bob', c.id, { value: true, dryRun: true });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ applied: false, violators: [{ rowId: emptyRow, value: null }] });
    expect((await pgColumn(ws, tbl.id, c.id))?.notnull).toBe(false);
    expect(await adminSql(`select required from public.data_columns where id = $1`, [c.id])).toEqual([{ required: false }]);
    expect((await auditOf(c.id)).map((a) => a.action)).toEqual(['column.add']);
  });

  test('setRequired with violators → 422 constraint_violators; after filling them → applied true and a null insert fails 23502', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('text', { key: 'name' }), colReq('multi_select', { key: 'tags' })]);
    const c = tbl.columns.find((x) => x.key === 'name')!;
    const tags = tbl.columns.find((x) => x.key === 'tags')!;
    const empty = await insertRow(tbl.id, { [await columnPhysicalOf(adminSql, tags.id)]: '{a}' });
    // archived rows count too
    await adminSql(`update ${await relOf(ws, tbl.id)} set archived_at = now() where id = $1`, [empty]);
    const r = await putRequired('bob', c.id, { value: true });
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({ code: 'constraint_violators', details: { violators: [{ rowId: empty, value: null }] } });
    expect((await pgColumn(ws, tbl.id, c.id))?.notnull).toBe(false);

    await adminSql(`update ${await relOf(ws, tbl.id)} set ${await columnPhysicalOf(adminSql, c.id)} = 'x'`);
    const ok = await putRequired('bob', c.id, { value: true });
    expect([ok.status, ok.body]).toEqual([200, { applied: true, violators: [] }]);
    expect((await pgColumn(ws, tbl.id, c.id))?.notnull).toBe(true);
    expect(await adminSql(`select required from public.data_columns where id = $1`, [c.id])).toEqual([{ required: true }]);
    await expect(insertRow(tbl.id, { [await columnPhysicalOf(adminSql, tags.id)]: '{a}' })).rejects.toMatchObject({ code: '23502' });
    expect((await auditOf(c.id)).map((a) => a.action)).toEqual(['column.add', 'column.set_required']);
    expect((await auditOf(c.id))[1].data).toEqual({ tableId: tbl.id, value: true });
    // setting it again changes nothing
    expect((await putRequired('bob', c.id, { value: true })).body).toEqual({ applied: true, violators: [] });

    // multi_select: '{}' counts as empty
    await adminSql(`update ${await relOf(ws, tbl.id)} set ${await columnPhysicalOf(adminSql, tags.id)} = '{}'`);
    const m = await putRequired('bob', tags.id, { value: true });
    expect(m.status).toBe(422);
    expect(m.body.details.violators).toEqual([{ rowId: empty, value: [] }]);
  });

  test('setRequired on a file column counts [] as empty and adds the non-empty check', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('file', { key: 'docs' })]);
    const f = tbl.columns.find((x) => x.key === 'docs')!;
    const row = await insertRow(tbl.id, { [await columnPhysicalOf(adminSql, f.id)]: '[]' });
    const r = await putRequired('bob', f.id, { value: true, dryRun: true });
    expect(r.body).toEqual({ applied: false, violators: [{ rowId: row, value: [] }] });
    await adminSql(`delete from ${await relOf(ws, tbl.id)}`);
    expect((await putRequired('bob', f.id, { value: true })).body.applied).toBe(true);
    await expect(insertRow(tbl.id, { [await columnPhysicalOf(adminSql, f.id)]: '[]' })).rejects.toMatchObject({ code: '23514' });
    // dropping it removes the check too
    expect((await putRequired('bob', f.id, { value: false })).body).toEqual({ applied: true, violators: [] });
    await insertRow(tbl.id, { [await columnPhysicalOf(adminSql, f.id)]: '[]' });
    await insertRow(tbl.id);
  });

  test('violators are capped at 20 samples', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('number', { key: 'qty' }), colReq('text', { key: 'code' })]);
    const qty = tbl.columns.find((x) => x.key === 'qty')!;
    const code = tbl.columns.find((x) => x.key === 'code')!;
    await adminSql(`insert into ${await relOf(ws, tbl.id)} (${await columnPhysicalOf(adminSql, code.id)}) select 'same' from generate_series(1, 30)`);
    const r = await putRequired('bob', qty.id, { value: true });
    expect(r.status).toBe(422);
    expect(r.body.details.violators).toHaveLength(20);
    const u = await putUnique('bob', code.id, { value: true, dryRun: true });
    expect(u.body.applied).toBe(false);
    expect(u.body.violators).toHaveLength(20);
  });

  test('setUnique treats " ACME " and "acme" as duplicates', async () => {
    const tbl = await makeTable(ws, 'bob', 'vendors', [colReq('text', { key: 'name' })]);
    const name = tbl.columns.find((x) => x.key === 'name')!;
    const a = await insertRow(tbl.id, { [await columnPhysicalOf(adminSql, name.id)]: ' ACME ' });
    const b = await insertRow(tbl.id, { [await columnPhysicalOf(adminSql, name.id)]: 'acme' });
    await insertRow(tbl.id, { [await columnPhysicalOf(adminSql, name.id)]: 'Globex' });
    await insertRow(tbl.id);
    await insertRow(tbl.id); // two nulls are not duplicates
    const r = await putUnique('bob', name.id, { value: true });
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('constraint_violators');
    expect(r.body.details.violators).toHaveLength(2);
    expect(new Set(r.body.details.violators.map((v: { rowId: string }) => v.rowId))).toEqual(new Set([a, b]));
    expect(r.body.details.violators.map((v: { value: string }) => v.value).sort()).toEqual([' ACME ', 'acme']);
    expect(await adminSql(`select 1 from pg_class where relname = $1`, [`ux_${name.id.replace(/-/g, '')}`])).toEqual([]);

    await adminSql(`update ${await relOf(ws, tbl.id)} set ${await columnPhysicalOf(adminSql, name.id)} = 'Acme Ltd' where id = $1`, [b]);
    const ok = await putUnique('bob', name.id, { value: true });
    expect([ok.status, ok.body]).toEqual([200, { applied: true, violators: [] }]);
    expect(await adminSql(`select "unique" u from public.data_columns where id = $1`, [name.id])).toEqual([{ u: true }]);
    await runMaintenanceJobs(t); // (Task 15a) a table with rows builds its unique index in a build_index job
    await expect(insertRow(tbl.id, { [await columnPhysicalOf(adminSql, name.id)]: 'globex ' })).rejects.toMatchObject({ code: '23505' });
    expect((await auditOf(name.id)).map((x) => x.action)).toEqual(['column.add', 'column.set_unique']);
  });

  test('setUnique on a number compares exact values; not allowed on multi_select, file, status, checkbox; system columns refused', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [
      colReq('number', { key: 'seq' }),
      colReq('multi_select', { key: 'tags' }),
      colReq('file', { key: 'docs' }),
      colReq('checkbox', { key: 'flag' }),
    ]);
    const seqCol = tbl.columns.find((x) => x.key === 'seq')!;
    const r1 = await insertRow(tbl.id, { [await columnPhysicalOf(adminSql, seqCol.id)]: 5 });
    const r2 = await insertRow(tbl.id, { [await columnPhysicalOf(adminSql, seqCol.id)]: 5 });
    await insertRow(tbl.id, { [await columnPhysicalOf(adminSql, seqCol.id)]: 6 });
    const dry = await putUnique('bob', seqCol.id, { value: true, dryRun: true });
    expect(dry.body.applied).toBe(false);
    expect(new Set(dry.body.violators.map((v: { rowId: string }) => v.rowId))).toEqual(new Set([r1, r2]));
    for (const key of ['tags', 'docs', 'flag']) {
      const r = await putUnique('bob', tbl.columns.find((x) => x.key === key)!.id, { value: true });
      expect([r.status, r.body.code]).toEqual([422, 'invalid_options']);
    }
    const status = await statusColumn(tbl.id);
    expect((await putUnique('bob', status.id, { value: true })).body.code).toBe('invalid_options');
    const rowNo = tbl.columns.find((x) => x.key === 'row_no')!;
    expect((await putUnique('bob', rowNo.id, { value: true })).body.code).toBe('system_column');
    expect((await putRequired('bob', rowNo.id, { value: true })).body.code).toBe('system_column');
    expect((await putRequired('carol', seqCol.id, { value: true })).status).toBe(403);
    expect((await putUnique('carol', seqCol.id, { value: true })).status).toBe(403);
    expect((await putUnique('bob', seqCol.id, { value: 'yes' })).body.code).toBe('validation_failed');
  });

  test('setUnique false drops the index; setRequired false drops not null', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('text', { key: 'code', unique: true, required: true })]);
    const code = tbl.columns.find((x) => x.key === 'code')!;
    const ux = `ux_${code.id.replace(/-/g, '')}`;
    expect(await adminSql(`select 1 from pg_class where relname = $1`, [ux])).toHaveLength(1);
    const dry = await putUnique('bob', code.id, { value: false, dryRun: true });
    expect(dry.body).toEqual({ applied: false, violators: [] });
    expect(await adminSql(`select 1 from pg_class where relname = $1`, [ux])).toHaveLength(1);
    expect((await putUnique('bob', code.id, { value: false })).body).toEqual({ applied: true, violators: [] });
    expect(await adminSql(`select 1 from pg_class where relname = $1`, [ux])).toEqual([]);
    await insertRow(tbl.id, { [await columnPhysicalOf(adminSql, code.id)]: 'x' });
    await insertRow(tbl.id, { [await columnPhysicalOf(adminSql, code.id)]: 'X' });
    expect((await putRequired('bob', code.id, { value: false })).body).toEqual({ applied: true, violators: [] });
    expect((await pgColumn(ws, tbl.id, code.id))?.notnull).toBe(false);
    await insertRow(tbl.id);
    expect(await adminSql(`select required, "unique" u from public.data_columns where id = $1`, [code.id])).toEqual([{ required: false, u: false }]);
    expect((await auditOf(code.id)).map((x) => [x.action, (x.data as { value: boolean }).value])).toEqual([
      ['column.add', undefined],
      ['column.set_unique', false],
      ['column.set_required', false],
    ]);
  });

  test('required link columns need linkOnDelete restrict or cascade (set_null would break not null)', async () => {
    const target = await makeTable(ws, 'bob', 'vendors', []);
    const tbl = await makeTable(ws, 'bob', 'orders', [
      colReq('link', { key: 'vendor', linkTableId: target.id }),
      colReq('link', { key: 'parent', linkTableId: target.id, linkOnDelete: 'restrict' }),
    ]);
    for (const over of [{}, { linkOnDelete: 'set_null' as const }]) {
      const r = await addCol('bob', tbl.id, colReq('link', { key: 'req_link', linkTableId: target.id, required: true, ...over }));
      expect([r.status, r.body.code]).toEqual([422, 'invalid_options']);
    }
    expect((await addCol('bob', tbl.id, colReq('link', { key: 'req_link', linkTableId: target.id, required: true, linkOnDelete: 'cascade' }))).status).toBe(201);
    const vendor = tbl.columns.find((x) => x.key === 'vendor')!;
    const r = await putRequired('bob', vendor.id, { value: true });
    expect([r.status, r.body.code]).toEqual([422, 'invalid_options']);
    const parent = tbl.columns.find((x) => x.key === 'parent')!;
    expect((await putRequired('bob', parent.id, { value: true })).body).toEqual({ applied: true, violators: [] });
  });

  test('archived table → 409 table_archived on all three routes', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('single_select', { key: 'stage' })]);
    const stage = tbl.columns.find((x) => x.key === 'stage')!;
    await as('bob').post(`/v1/tables/${tbl.id}/archive`);
    for (const r of [
      await putOptions('bob', stage.id, { choices: [choice('a')] }),
      await putRequired('bob', stage.id, { value: true }),
      await putUnique('bob', stage.id, { value: true }),
    ]) {
      expect([r.status, r.body.code]).toEqual([409, 'table_archived']);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Task 8: changeColumnType with dry run, forceNull and the large-table warning
// ---------------------------------------------------------------------------------------------------------------

describe('[tables] changeColumnType', () => {
  let ws: string;
  beforeEach(async () => {
    ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member' })).id;
  });

  const changeType = (user: SeedUser, id: string, body: unknown) => as(user).post(`/v1/columns/${id}/change-type`).send(body as object);
  /** Inserts one row (superuser) with the given physical cells; returns its id. */
  const insertRow = async (tableId: string, cells: Record<string, unknown> = {}): Promise<string> => {
    const names = Object.keys(cells);
    const q = names.length
      ? `insert into ${await relOf(ws, tableId)} (${names.map((n) => `"${n}"`).join(', ')}) values (${names.map((_, i) => `$${i + 1}`).join(', ')}) returning id`
      : `insert into ${await relOf(ws, tableId)} default values returning id`;
    return (await adminSql<{ id: string }>(q, Object.values(cells)))[0].id;
  };

  async function statusColumnFor(tableId: string): Promise<{ id: string }> {
    const workflowId = uuidv7();
    await adminSql(`insert into public.workflows (workspace_id, id, key, name) values ($1, $2, $3, 'Approval')`, [ws, workflowId, `wf_${workflowId.slice(-8)}`]);
    const ctx = ctxOf('bob', ws);
    return withService((db, tables) =>
      db.withDdl(ctx, tableId, (tx) => tables.addStatusColumn(tx, ctx, tableId, { key: 'approval', label: 'Approval' }, workflowId)),
    );
  }

  test('dryRun returns failing sample rows and changes nothing', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('text', { key: 'qty' })]);
    const qty = tbl.columns.find((c) => c.key === 'qty')!;
    await insertRow(tbl.id, { [await columnPhysicalOf(adminSql, qty.id)]: '5' });
    await insertRow(tbl.id, { [await columnPhysicalOf(adminSql, qty.id)]: '7' });
    const seven = await insertRow(tbl.id, { [await columnPhysicalOf(adminSql, qty.id)]: 'seven' });
    const r = await changeType('bob', qty.id, { type: 'number', dryRun: true });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: false, rowCount: 3, failures: [{ rowId: seven, value: 'seven' }], warnings: [] });
    expect((await pgColumn(ws, tbl.id, qty.id))?.data_type).toBe('text');
    expect(await adminSql(`select "unique" u from public.data_columns where id = $1`, [qty.id])).toEqual([{ u: false }]);
  });

  test('apply with failures → 422 conversion_failed; forceNull nulls the bad cell; version and row_history are untouched', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('text', { key: 'qty' })]);
    const qty = tbl.columns.find((c) => c.key === 'qty')!;
    const ok = await insertRow(tbl.id, { [await columnPhysicalOf(adminSql, qty.id)]: '5' });
    const bad = await insertRow(tbl.id, { [await columnPhysicalOf(adminSql, qty.id)]: 'seven' });
    // the two inserts above already wrote row_history (a non-null value on a live column); the type change must add none
    const historyBefore = await adminSql(`select 1 from public.row_history where table_id = $1`, [tbl.id]);

    const refused = await changeType('bob', qty.id, { type: 'number', dryRun: false });
    expect(refused.status).toBe(422);
    expect(refused.body).toMatchObject({ code: 'conversion_failed', details: { failures: [{ rowId: bad, value: 'seven' }] } });
    expect((await pgColumn(ws, tbl.id, qty.id))?.data_type).toBe('text');

    const applied = await changeType('bob', qty.id, { type: 'number', dryRun: false, forceNull: true });
    expect(applied.status).toBe(200);
    expect(applied.body).toEqual({ ok: true, rowCount: 2, failures: [], warnings: [] });
    expect((await pgColumn(ws, tbl.id, qty.id))?.data_type).toBe('numeric');
    const rows = await adminSql<{ id: string; v: string | null; version: number }>(
      `select id, ${await columnPhysicalOf(adminSql, qty.id)} v, version from ${await relOf(ws, tbl.id)} order by id`,
    );
    expect(rows).toEqual([
      { id: ok, v: '5', version: 1 },
      { id: bad, v: null, version: 1 },
    ]);
    // an ALTER … USING fires no row triggers: no NEW row_history entries from the type change itself
    expect(await adminSql(`select 1 from public.row_history where table_id = $1`, [tbl.id])).toEqual(historyBefore);
  });

  test('failures are capped at 20 samples', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('text', { key: 'qty' })]);
    const qty = tbl.columns.find((c) => c.key === 'qty')!;
    await adminSql(`insert into ${await relOf(ws, tbl.id)} (${await columnPhysicalOf(adminSql, qty.id)}) select 'nope' from generate_series(1, 25)`);
    const r = await changeType('bob', qty.id, { type: 'number', dryRun: true });
    expect(r.status).toBe(200);
    expect(r.body.rowCount).toBe(25);
    expect(r.body.failures).toHaveLength(20);
  });

  test('above 100k rows the result warns large_table (dryRun only)', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('text', { key: 'qty' })]);
    const qty = tbl.columns.find((c) => c.key === 'qty')!;
    await adminSql(`insert into ${await relOf(ws, tbl.id)} (id) select gen_random_uuid() from generate_series(1, 100001)`);
    const r = await changeType('bob', qty.id, { type: 'number', dryRun: true });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, rowCount: 100001, failures: [], warnings: ['large_table'] });
    expect((await pgColumn(ws, tbl.id, qty.id))?.data_type).toBe('text');
  }, 60_000);

  test('indexes follow the new type: text (btree+trgm) → number (btree only)', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('text', { key: 'qty' })]);
    const qty = tbl.columns.find((c) => c.key === 'qty')!;
    expect(await indexKinds(ws, tbl.id, qty.id)).toEqual(['btree', 'trgm']);
    const r = await changeType('bob', qty.id, { type: 'number', dryRun: false });
    expect(r.status).toBe(200);
    expect(await indexKinds(ws, tbl.id, qty.id)).toEqual(['btree']);
  });

  test('unique carries over when the new type still allows it', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('text', { key: 'code', unique: true })]);
    const code = tbl.columns.find((c) => c.key === 'code')!;
    await insertRow(tbl.id, { [await columnPhysicalOf(adminSql, code.id)]: '5' });
    const r = await changeType('bob', code.id, { type: 'number', dryRun: false });
    expect(r.status).toBe(200);
    await runMaintenanceJobs(t); // (Task 15a) the recreated indexes of a table with rows come from a build_index job
    await expect(adminSql(`insert into ${await relOf(ws, tbl.id)} (${await columnPhysicalOf(adminSql, code.id)}) values (5)`)).rejects.toMatchObject({ code: '23505' });
    await adminSql(`insert into ${await relOf(ws, tbl.id)} (${await columnPhysicalOf(adminSql, code.id)}) values (6)`);
  });

  test('unique that the new type cannot keep → 422 invalid_options; nothing changes', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('text', { key: 'code', unique: true })]);
    const code = tbl.columns.find((c) => c.key === 'code')!;
    const r = await changeType('bob', code.id, { type: 'multi_select', dryRun: false, options: { choices: [{ value: 'a', label: 'A' }] } });
    expect([r.status, r.body.code]).toEqual([422, 'invalid_options']);
    expect((await pgColumn(ws, tbl.id, code.id))?.data_type).toBe('text');
    expect(await adminSql(`select "unique" u, type from public.data_columns where id = $1`, [code.id])).toEqual([{ u: true, type: 'text' }]);
  });

  test('unique column → checkbox → 422 invalid_options; nothing changes', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('text', { key: 'code', unique: true })]);
    const code = tbl.columns.find((c) => c.key === 'code')!;
    const r = await changeType('bob', code.id, { type: 'checkbox', dryRun: false });
    expect([r.status, r.body.code]).toEqual([422, 'invalid_options']);
    expect((await pgColumn(ws, tbl.id, code.id))?.data_type).toBe('text');
    expect(await adminSql(`select "unique" u, type from public.data_columns where id = $1`, [code.id])).toEqual([{ u: true, type: 'text' }]);
  });

  test('required column converts cleanly when every value converts; not null is preserved', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('text', { key: 'qty', required: true })]);
    const qty = tbl.columns.find((c) => c.key === 'qty')!;
    await insertRow(tbl.id, { [await columnPhysicalOf(adminSql, qty.id)]: '5' });
    await insertRow(tbl.id, { [await columnPhysicalOf(adminSql, qty.id)]: '7' });
    const r = await changeType('bob', qty.id, { type: 'number', dryRun: false });
    expect(r.status).toBe(200);
    expect(await pgColumn(ws, tbl.id, qty.id)).toMatchObject({ data_type: 'numeric', notnull: true });
    await expect(insertRow(tbl.id)).rejects.toMatchObject({ code: '23502' });
  });

  test('forceNull on a required column with failures → 422 constraint_violators; nothing changes', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('text', { key: 'qty', required: true })]);
    const qty = tbl.columns.find((c) => c.key === 'qty')!;
    await insertRow(tbl.id, { [await columnPhysicalOf(adminSql, qty.id)]: '5' });
    const bad = await insertRow(tbl.id, { [await columnPhysicalOf(adminSql, qty.id)]: 'seven' });
    const r = await changeType('bob', qty.id, { type: 'number', dryRun: false, forceNull: true });
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({ code: 'constraint_violators', details: { violators: [{ rowId: bad, value: 'seven' }] } });
    expect((await pgColumn(ws, tbl.id, qty.id))?.data_type).toBe('text');
  });

  test('changing to the column’s own type → 422 validation_failed', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('text', { key: 'name' })]);
    const name = tbl.columns.find((c) => c.key === 'name')!;
    const r = await changeType('bob', name.id, { type: 'text', dryRun: false });
    expect([r.status, r.body.code]).toEqual([422, 'validation_failed']);
  });

  test('text → single_select applies the new choices, resyncs the check constraint and audits column.change_type', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('text', { key: 'stage' })]);
    const stage = tbl.columns.find((c) => c.key === 'stage')!;
    await insertRow(tbl.id, { [await columnPhysicalOf(adminSql, stage.id)]: 'new' });
    const choices = [{ value: 'new', label: 'New' }, { value: 'done', label: 'Done' }];
    const r = await changeType('bob', stage.id, { type: 'single_select', dryRun: false, options: { choices } });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true, rowCount: 1, failures: [], warnings: [] });
    const col = (await as('bob').get(`/v1/tables/${tbl.id}`)).body.columns.find((c: { id: string }) => c.id === stage.id);
    expect(col).toMatchObject({ type: 'single_select', options: { choices } });
    await expect(adminSql(`insert into ${await relOf(ws, tbl.id)} (${await columnPhysicalOf(adminSql, stage.id)}) values ('nope')`)).rejects.toMatchObject({ code: '23514' });
    expect(await adminSql(`select action, data from public.audit_log where target_id = $1 order by id`, [stage.id])).toEqual([
      { action: 'column.add', data: { tableId: tbl.id, key: 'stage', type: 'text' } },
      { action: 'column.change_type', data: { tableId: tbl.id, from: 'text', to: 'single_select', forceNull: false } },
    ]);
  });

  test('a defaultValue that still fits the new type is carried over (coerced)', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('text', { key: 'qty', defaultValue: '42' })]);
    const qty = tbl.columns.find((c) => c.key === 'qty')!;
    expect(qty.defaultValue).toBe('42');
    const r = await changeType('bob', qty.id, { type: 'number', dryRun: false });
    expect(r.status).toBe(200);
    const col = (await as('bob').get(`/v1/tables/${tbl.id}`)).body.columns.find((c: { id: string }) => c.id === qty.id);
    expect(col.defaultValue).toBe(42);
    expect(await adminSql(`select action, data from public.audit_log where target_id = $1 and action = 'column.change_type'`, [qty.id])).toEqual([
      { action: 'column.change_type', data: { tableId: tbl.id, from: 'text', to: 'number', forceNull: false } },
    ]);
  });

  test('a defaultValue that no longer fits the new type is cleared and reported on the audit', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('text', { key: 'stage', defaultValue: 'zzz' })]);
    const stage = tbl.columns.find((c) => c.key === 'stage')!;
    expect(stage.defaultValue).toBe('zzz');
    const choices = [{ value: 'new', label: 'New' }, { value: 'done', label: 'Done' }];
    const r = await changeType('bob', stage.id, { type: 'single_select', dryRun: false, options: { choices } });
    expect(r.status).toBe(200);
    const col = (await as('bob').get(`/v1/tables/${tbl.id}`)).body.columns.find((c: { id: string }) => c.id === stage.id);
    expect(col.defaultValue).toBeNull();
    expect(await adminSql(`select action, data from public.audit_log where target_id = $1 and action = 'column.change_type'`, [stage.id])).toEqual([
      { action: 'column.change_type', data: { tableId: tbl.id, from: 'text', to: 'single_select', forceNull: false, defaultValueCleared: true } },
    ]);
  });

  test('checkbox → text keeps a null cell null (not the string \'false\')', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('checkbox', { key: 'flag' })]);
    const flag = tbl.columns.find((c) => c.key === 'flag')!;
    const truthy = await insertRow(tbl.id, { [await columnPhysicalOf(adminSql, flag.id)]: true });
    const falsy = await insertRow(tbl.id, { [await columnPhysicalOf(adminSql, flag.id)]: false });
    const empty = await insertRow(tbl.id);
    const r = await changeType('bob', flag.id, { type: 'text', dryRun: false });
    expect(r.status).toBe(200);
    const rows = await adminSql<{ id: string; v: string | null }>(`select id, ${await columnPhysicalOf(adminSql, flag.id)} v from ${await relOf(ws, tbl.id)} order by id`);
    expect(rows).toEqual(
      expect.arrayContaining([
        { id: truthy, v: 'true' },
        { id: falsy, v: 'false' },
        { id: empty, v: null },
      ]),
    );
  });

  test('trigger config follows isSearchable after the type change', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('text', { key: 'code' })]);
    const code = tbl.columns.find((c) => c.key === 'code')!;
    expect((await triggerConfig(ws, tbl.id)).search).toEqual([await columnPhysicalOf(adminSql, code.id)]);
    const r = await changeType('bob', code.id, { type: 'number', dryRun: false });
    expect(r.status).toBe(200);
    expect((await triggerConfig(ws, tbl.id)).search).toEqual([]);
  });

  test('link → text: 422 conversion_failed "No conversion from link to text"', async () => {
    const target = await makeTable(ws, 'bob', 'vendors', []);
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('link', { key: 'vendor', linkTableId: target.id })]);
    const vendor = tbl.columns.find((c) => c.key === 'vendor')!;
    const r = await changeType('bob', vendor.id, { type: 'text', dryRun: false });
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({ code: 'conversion_failed', message: 'No conversion from link to text', details: { failures: [] } });
  });

  test('status source → status_column; status target → status_column; system source/target → system_column', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('text', { key: 'name' })]);
    const status = await statusColumnFor(tbl.id);
    const fromStatus = await changeType('bob', status.id, { type: 'text', dryRun: false });
    expect([fromStatus.status, fromStatus.body.code]).toEqual([422, 'status_column']);

    const name = tbl.columns.find((c) => c.key === 'name')!;
    const toStatus = await changeType('bob', name.id, { type: 'status', dryRun: false });
    expect([toStatus.status, toStatus.body.code]).toEqual([422, 'status_column']);

    const rowNo = tbl.columns.find((c) => c.key === 'row_no')!;
    const fromSystem = await changeType('bob', rowNo.id, { type: 'text', dryRun: false });
    expect([fromSystem.status, fromSystem.body.code]).toEqual([422, 'system_column']);

    const toSystem = await changeType('bob', name.id, { type: 'auto_number', dryRun: false });
    expect([toSystem.status, toSystem.body.code]).toEqual([422, 'system_column']);
  });

  test('carol → 403 missing_permission; unknown column → 404; archived table → 409 table_archived', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('text', { key: 'qty' })]);
    const qty = tbl.columns.find((c) => c.key === 'qty')!;
    const denied = await changeType('carol', qty.id, { type: 'number', dryRun: false });
    expect(denied.status).toBe(403);
    expect(denied.body).toMatchObject({ code: 'missing_permission', details: { permission: 'manage_tables' } });
    expect((await changeType('bob', uuidv7(), { type: 'number', dryRun: false })).status).toBe(404);
    await as('bob').post(`/v1/tables/${tbl.id}/archive`);
    const archived = await changeType('bob', qty.id, { type: 'number', dryRun: false });
    expect([archived.status, archived.body.code]).toEqual([409, 'table_archived']);
  });
});

describe('[tables] delete and purge', () => {
  let ws: string;
  beforeEach(async () => {
    ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member' })).id;
  });

  /** Inserts one row (superuser) with the given physical cells; returns its id. */
  const insertRow = async (tableId: string, cells: Record<string, unknown> = {}): Promise<string> => {
    const names = Object.keys(cells);
    const q = names.length
      ? `insert into ${await relOf(ws, tableId)} (${names.map((n) => `"${n}"`).join(', ')}) values (${names.map((_, i) => `$${i + 1}`).join(', ')}) returning id`
      : `insert into ${await relOf(ws, tableId)} default values returning id`;
    return (await adminSql<{ id: string }>(q, Object.values(cells)))[0].id;
  };

  /** A workflow with a status column on `tableId`, bound (via `table_workflows`, adminSql) so `column_in_use` fires. */
  async function boundStatusColumn(tableId: string): Promise<{ id: string; workflowId: string; workflowName: string }> {
    const workflowId = uuidv7();
    const workflowName = 'Approval';
    await adminSql(`insert into public.workflows (workspace_id, id, key, name) values ($1, $2, $3, $4)`, [ws, workflowId, `wf_${workflowId.slice(-8)}`, workflowName]);
    const ctx = ctxOf('bob', ws);
    const col = await withService((db, tables) =>
      db.withDdl(ctx, tableId, (tx) => tables.addStatusColumn(tx, ctx, tableId, { key: 'approval', label: 'Approval' }, workflowId)),
    );
    await adminSql(
      `insert into public.table_workflows (workspace_id, id, table_id, workflow_id, status_column_id) values ($1, $2, $3, $4, $5)`,
      [ws, uuidv7(), tableId, workflowId, col.id],
    );
    return { id: col.id, workflowId, workflowName };
  }

  test('deleteColumn hides the column and stops returning it', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('text', { key: 'notes' })]);
    const notes = tbl.columns.find((c) => c.key === 'notes')!;
    const del = await as('bob').delete(`/v1/columns/${notes.id}`);
    expect(del.status).toBe(204);
    expect(del.text).toBe('');
    const got = await as('bob').get(`/v1/tables/${tbl.id}`);
    expect((got.body.columns as { key: string }[]).map((c) => c.key)).not.toContain('notes');
  });

  test('deleteColumn refuses writes to the deleted key with 422 invalid_values (RowWriter, Task 11)', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('text', { key: 'notes' })]);
    const notes = tbl.columns.find((c) => c.key === 'notes')!;
    const row = await insertRow(tbl.id, { [await columnPhysicalOf(adminSql, notes.id)]: 'zebra' });
    expect((await as('bob').delete(`/v1/columns/${notes.id}`)).status).toBe(204);
    const r = await as('bob').patch(`/v1/tables/${tbl.id}/rows/${row}`).send({ values: { notes: 'new' }, expectedVersion: 1 });
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({ code: 'invalid_values', details: { errors: { notes: 'Unknown column' } } });
  });

  test("a deleted column's key is reusable and its values leave search_text after purge", async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('text', { key: 'notes' })]);
    const notes = tbl.columns.find((c) => c.key === 'notes')!;
    const row = await insertRow(tbl.id, { [await columnPhysicalOf(adminSql, notes.id)]: 'zebra' });
    expect(await adminSql(`select search_text from ${await relOf(ws, tbl.id)} where id = $1`, [row])).toEqual([{ search_text: 'zebra' }]);

    expect((await as('bob').delete(`/v1/columns/${notes.id}`)).status).toBe(204);
    // not purged yet: the physical column and its stale search_text are still there
    expect(await pgColumn(ws, tbl.id, notes.id)).toMatchObject({ data_type: 'text' });
    expect(await adminSql(`select search_text from ${await relOf(ws, tbl.id)} where id = $1`, [row])).toEqual([{ search_text: 'zebra' }]);

    expect(await runPurgeJobs(t)).toBeGreaterThan(0);
    expect(await pgColumn(ws, tbl.id, notes.id)).toBeUndefined();
    expect(await adminSql(`select search_text from ${await relOf(ws, tbl.id)} where id = $1`, [row])).toEqual([
      { search_text: expect.not.stringContaining('zebra') },
    ]);

    const reused = await addCol('bob', tbl.id, { key: 'notes', label: 'Notes again', type: 'number' });
    expect(reused.status).toBe(201);
    expect(reused.body.key).toBe('notes');
    expect(reused.body.id).not.toBe(notes.id);
  });

  test('a status column cannot be deleted while bound → 409 column_in_use with usedBy binding', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', []);
    const status = await boundStatusColumn(tbl.id);
    const r = await as('bob').delete(`/v1/columns/${status.id}`);
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: 'column_in_use', details: { usedBy: [{ kind: 'binding', id: status.workflowId, name: status.workflowName }] } });
  });

  test('an Inflow sync using the column (upsert key or mapping) → 409 column_in_use with usedBy inflow_sync', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('text', { key: 'code' })]);
    const code = tbl.columns.find((c) => c.key === 'code')!;
    const connectionId = uuidv7();
    await adminSql(`insert into public.inflow_connections (workspace_id, id, connector_key, name) values ($1, $2, 'demo', 'Demo')`, [ws, connectionId]);
    const syncId = uuidv7();
    await adminSql(
      `insert into public.inflow_syncs (workspace_id, id, table_id, connection_id, name, stream, upsert_key_column_id)
       values ($1, $2, $3, $4, 'Sync 1', 'items', $5)`,
      [ws, syncId, tbl.id, connectionId, code.id],
    );
    const r = await as('bob').delete(`/v1/columns/${code.id}`);
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: 'column_in_use', details: { usedBy: [{ kind: 'inflow_sync', id: syncId, name: 'Sync 1' }] } });
  });

  test('a form field bound to the column (any nesting) → 409 column_in_use with usedBy form', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('text', { key: 'notes' })]);
    const notes = tbl.columns.find((c) => c.key === 'notes')!;
    const formId = uuidv7();
    await adminSql(`insert into public.forms (workspace_id, id, key, name, table_id) values ($1, $2, 'intake', 'Intake', $3)`, [ws, formId, tbl.id]);
    const definition = {
      schema_version: 3,
      settings: { store_at: null, submit_label: 'Submit', layout: 'single' },
      sections: [{ key: 's1', fields: [{ key: 'g1', type: 'group', fields: [{ key: 'f1', type: 'text', column: 'notes' }] }] }],
      actions: [],
    };
    await adminSql(`insert into public.form_versions (workspace_id, id, form_id, version, status, definition) values ($1, $2, $3, 1, 'draft', $4)`, [
      ws, uuidv7(), formId, JSON.stringify(definition),
    ]);
    const r = await as('bob').delete(`/v1/columns/${notes.id}`);
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: 'column_in_use', details: { usedBy: [{ kind: 'form', id: formId, name: 'Intake' }] } });
  });

  test('a table_access scope mentioning row.<key> → 409 column_in_use with usedBy access_scope', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('member', { key: 'owner' })], { memberActions: null });
    const owner = tbl.columns.find((c) => c.key === 'owner')!;
    const accessId = uuidv7();
    await adminSql(`insert into public.table_access (workspace_id, id, table_id, role_key, scopes) values ($1, $2, $3, 'member', $4)`, [
      ws, accessId, tbl.id, JSON.stringify({ view: { '==': [{ var: 'row.owner' }, { var: 'actor.id' }] } }),
    ]);
    const r = await as('bob').delete(`/v1/columns/${owner.id}`);
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: 'column_in_use', details: { usedBy: [{ kind: 'access_scope', id: accessId, name: 'member' }] } });
  });

  test('deleting the title column clears titleColumnId instead of refusing', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('text', { key: 'name' })]);
    const name = tbl.columns.find((c) => c.key === 'name')!;
    expect((await as('bob').patch(`/v1/tables/${tbl.id}`).send({ titleColumnId: name.id })).status).toBe(200);
    const del = await as('bob').delete(`/v1/columns/${name.id}`);
    expect(del.status).toBe(204);
    const got = await as('bob').get(`/v1/tables/${tbl.id}`);
    expect(got.body.titleColumnId).toBeNull();
  });

  test('a system column cannot be deleted → 422 system_column', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', []);
    const rowNo = tbl.columns.find((c) => c.key === 'row_no')!;
    const r = await as('bob').delete(`/v1/columns/${rowNo.id}`);
    expect([r.status, r.body.code]).toEqual([422, 'system_column']);
  });

  test('deleteColumn: carol → 403 missing_permission; unknown column → 404; archived table → 409 table_archived', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('text', { key: 'notes' })]);
    const notes = tbl.columns.find((c) => c.key === 'notes')!;
    const denied = await as('carol').delete(`/v1/columns/${notes.id}`);
    expect(denied.status).toBe(403);
    expect(denied.body).toMatchObject({ code: 'missing_permission', details: { permission: 'manage_tables' } });
    expect((await as('bob').delete(`/v1/columns/${uuidv7()}`)).status).toBe(404);
    await as('bob').post(`/v1/tables/${tbl.id}/archive`);
    const archived = await as('bob').delete(`/v1/columns/${notes.id}`);
    expect([archived.status, archived.body.code]).toEqual([409, 'table_archived']);
  });

  test('audits column.delete and enqueues purge_column', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('text', { key: 'notes' })]);
    const notes = tbl.columns.find((c) => c.key === 'notes')!;
    expect((await as('bob').delete(`/v1/columns/${notes.id}`)).status).toBe(204);
    expect(await adminSql(`select action, data from public.audit_log where target_id = $1 and action = 'column.delete'`, [notes.id])).toEqual([
      { action: 'column.delete', data: { tableId: tbl.id, key: 'notes' } },
    ]);
    expect(
      await adminSql(`select kind, queue, status, payload from public.jobs where workspace_id = $1 and kind = 'purge_column'`, [ws]),
    ).toEqual([{ kind: 'purge_column', queue: 'wb_maintenance', status: 'pending', payload: { tableId: tbl.id, columnId: notes.id, flagged: true } }]);
  });

  // Task 13 (02 §3 RowsModule): the hard-delete path E enqueues for `on_delete: 'delete'`. No HTTP caller of A's
  // own enqueues `purge_rows` (Inflow, Wave 2), so this drives it directly through `JOBS_PORT`, the same seam
  // `RowEvents`/other `wb_maintenance` producers use.
  test('wb_maintenance purge_rows deletes the given rows (table stays live) and dispatches the event', async () => {
    const tbl = await makeTable(ws, 'bob', 'purge_rows_tbl', [colReq('text', { key: 'name' })]);
    const nameCol = await columnPhysicalOf(adminSql, tbl.columns.find((c) => c.key === 'name')!.id);
    const keep = await insertRow(tbl.id, { [nameCol]: 'keep' });
    const gone1 = await insertRow(tbl.id, { [nameCol]: 'gone1' });
    const gone2 = await insertRow(tbl.id, { [nameCol]: 'gone2' });

    const jobs = t.app.get(JOBS_PORT);
    const ctx: TenantContext = { workspaceId: ws, actor: { kind: 'system', userId: null, roles: [], attributes: {} }, requestId: 'purge-rows-test' };
    await t.app.get(DbService).withTenant(ctx, (tx) =>
      jobs.enqueue(tx, {
        workspaceId: ws,
        kind: 'purge_rows',
        jobId: uuidv7(),
        idempotencyKey: `purge_rows:${tbl.id}:${gone1}`,
        depth: 0,
        rootRunId: null,
        payload: { tableId: tbl.id, rowIds: [gone1, gone2] },
      }),
    );
    expect(await runPurgeJobs(t)).toBeGreaterThan(0);

    const remaining = await adminSql<{ id: string }>(`select id from ${await relOf(ws, tbl.id)}`);
    expect(remaining.map((r) => r.id)).toEqual([keep]);
    // the table itself is untouched (still there for the next request), unlike purge_table
    expect(await adminSql(`select 1 from pg_class where oid = to_regclass($1)`, [await relOf(ws, tbl.id)])).toHaveLength(1);
  });

  // Task 13 review fix: `purge_rows` now takes the table's shared advisory lock (same key `RowWriter` takes shared
  // and `purge_column`/a DDL swap take exclusive), so it must still tolerate a table that is already gone by the
  // time its job runs (raced to completion by `purge_table`/`purge_column`) — a no-op, not an error.
  test('wb_maintenance purge_rows on an already-purged (physically gone) table is a no-op', async () => {
    const tbl = await makeTable(ws, 'bob', 'purge_rows_gone', []);
    const goneRel = await relOf(ws, tbl.id); // read before the purge removes the catalogue row
    await as('bob').post(`/v1/tables/${tbl.id}/archive`);
    const purged = await as('bob').post(`/v1/tables/${tbl.id}/purge`);
    expect(purged.status).toBe(204);
    expect(await adminSql(`select 1 from pg_class where oid = to_regclass($1)`, [goneRel])).toEqual([]);

    const jobs = t.app.get(JOBS_PORT);
    const ctx: TenantContext = { workspaceId: ws, actor: { kind: 'system', userId: null, roles: [], attributes: {} }, requestId: 'purge-rows-gone-test' };
    await t.app.get(DbService).withTenant(ctx, (tx) =>
      jobs.enqueue(tx, {
        workspaceId: ws,
        kind: 'purge_rows',
        jobId: uuidv7(),
        idempotencyKey: `purge_rows:${tbl.id}:gone`,
        depth: 0,
        rootRunId: null,
        payload: { tableId: tbl.id, rowIds: [uuidv7()] },
      }),
    );
    await expect(runPurgeJobs(t)).resolves.toBeGreaterThan(0); // drains without throwing
  });

  test('purge of a live table → 409 table_not_archived; archive then purge → 204, physical table gone, metadata gone', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', []);
    const liveRel = await relOf(ws, tbl.id); // read before the purge removes the catalogue row
    const live = await as('bob').post(`/v1/tables/${tbl.id}/purge`);
    expect([live.status, live.body.code]).toEqual([409, 'table_not_archived']);

    await as('bob').post(`/v1/tables/${tbl.id}/archive`);
    const purged = await as('bob').post(`/v1/tables/${tbl.id}/purge`);
    expect(purged.status).toBe(204);
    expect(purged.text).toBe('');
    expect(await adminSql(`select 1 from pg_class where oid = to_regclass($1)`, [liveRel])).toEqual([]);
    expect(await adminSql(`select 1 from public.data_tables where id = $1`, [tbl.id])).toEqual([]);
    expect(await adminSql(`select action from public.audit_log where target_id = $1 and action = 'table.purge'`, [tbl.id])).toEqual([{ action: 'table.purge' }]);
    expect(
      await adminSql(`select kind, queue, status, payload from public.jobs where workspace_id = $1 and kind = 'purge_table'`, [ws]),
    ).toEqual([{ kind: 'purge_table', queue: 'wb_maintenance', status: 'pending', payload: { tableId: tbl.id } }]);
  });

  test('purge of a link target still linked from a live table → 409 column_in_use', async () => {
    const target = await makeTable(ws, 'bob', 'vendors', []);
    const orders = await makeTable(ws, 'bob', 'orders', [colReq('link', { key: 'vendor', linkTableId: target.id })]);
    const vendorCol = orders.columns.find((c) => c.key === 'vendor')!;
    await as('bob').post(`/v1/tables/${target.id}/archive`);
    const r = await as('bob').post(`/v1/tables/${target.id}/purge`);
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: 'column_in_use', details: { usedBy: [{ kind: 'link', id: vendorCol.id, name: 'vendor', tableId: orders.id }] } });
    expect(await adminSql(`select 1 from pg_class where oid = to_regclass($1)`, [await relOf(ws, target.id)])).toHaveLength(1);
  });

  // Known issue (Task 9 review): `inflow_syncs.table_id` (Track E's 0006) has `on delete` unspecified = `no action`,
  // so without this guard `purgeTable` would fail the `delete from public.data_tables` with a raw FK-violation
  // error (500) instead of a clean 409. Guard added in tables.service.ts#purgeTable; E's migration is untouched.
  test('purge of a table with a live Inflow sync → 409 column_in_use with usedBy inflow_sync', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', []);
    const connectionId = uuidv7();
    await adminSql(`insert into public.inflow_connections (workspace_id, id, connector_key, name) values ($1, $2, 'demo', 'Demo')`, [ws, connectionId]);
    const syncId = uuidv7();
    await adminSql(`insert into public.inflow_syncs (workspace_id, id, table_id, connection_id, name, stream) values ($1, $2, $3, $4, 'Sync 1', 'items')`, [
      ws, syncId, tbl.id, connectionId,
    ]);
    await as('bob').post(`/v1/tables/${tbl.id}/archive`);
    const r = await as('bob').post(`/v1/tables/${tbl.id}/purge`);
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: 'column_in_use', details: { usedBy: [{ kind: 'inflow_sync', id: syncId, name: 'Sync 1' }] } });
    // the table survives: this guard is what stands between this and a raw FK-violation 500
    expect(await adminSql(`select 1 from pg_class where oid = to_regclass($1)`, [await relOf(ws, tbl.id)])).toHaveLength(1);
    expect(await adminSql(`select 1 from public.data_tables where id = $1`, [tbl.id])).toHaveLength(1);
  });

  test('purge: carol → 403 missing_permission; unknown table → 404', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', []);
    await as('bob').post(`/v1/tables/${tbl.id}/archive`);
    const denied = await as('carol').post(`/v1/tables/${tbl.id}/purge`);
    expect(denied.status).toBe(403);
    expect(denied.body).toMatchObject({ code: 'missing_permission', details: { permission: 'manage_tables' } });
    expect((await as('bob').post(`/v1/tables/${uuidv7()}/purge`)).status).toBe(404);
  });
});
