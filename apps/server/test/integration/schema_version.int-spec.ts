import type { ColumnDTO, TableDTO, TableMeta } from '@wb/types';
import { sql } from 'kysely';
import { PlatformError } from '../../src/common/errors';
import { render } from '../../src/common/error.filter';
import type { Actor, TenantContext } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { AccessService } from '../../src/modules/access/access.service';
import { RowWriter } from '../../src/modules/rows/row-writer';
jest.mock('../../src/modules/tables/ddl/schema-version', () => {
  const actual = jest.requireActual('../../src/modules/tables/ddl/schema-version');
  return { ...actual, bumpSchemaVersion: jest.fn(actual.bumpSchemaVersion) };
});
import { DdlExecutor } from '../../src/modules/tables/ddl/ddl-executor';
import { guards, tableRef } from '../../src/modules/tables/ddl/physical';
import * as schemaVersionModule from '../../src/modules/tables/ddl/schema-version';
import { TableCatalog } from '../../src/modules/tables/table-catalog';
import { createTestApp, type TestApp } from '../support/app';
import { adminClient, adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace, toTableMeta } from '../support/factories';
import { FakeRowAccess } from '../support/fake-access';
import { as } from '../support/http';
import { SEED } from '../support/tokens';

// Task 5 (readable physical names): per-table schema_version, the tableRef guard (WB001), TableCatalog.withMeta's
// single reload-and-retry, 409 schema_changed, and the RowWriter check.

jest.setTimeout(120_000);

const fake = new FakeRowAccess();
let t: TestApp;
let db: DbService;
let catalog: TableCatalog;
let ws: string;
let ctx: TenantContext;
const actor: Actor = { kind: 'user', userId: SEED.users.bob, roles: [], attributes: {} };

beforeAll(async () => {
  t = await createTestApp({ providers: [fake.provider()] });
  fake.delegateTo(t.app.get(AccessService));
  db = t.app.get(DbService);
  catalog = t.app.get(TableCatalog);
  ws = (await makeWorkspace('alice', { bob: 'admin' })).id;
  ctx = { workspaceId: ws, actor, requestId: 'schema-version' };
});
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
});

let seq = 0;
const version = async (tableId: string): Promise<number> =>
  Number((await adminSql<{ v: string }>(`select schema_version v from public.data_tables where id = $1`, [tableId]))[0].v);
const newTable = (cols = [colReq('text', { key: 'name' })]): Promise<TableDTO> => makeTable(ws, 'bob', `sv_${++seq}`, cols);
const runner = <T>(fn: (tx: Parameters<Parameters<DbService['withTenant']>[1]>[0]) => Promise<T>): Promise<T> => db.withTenant(ctx, fn);
/** A data query that names the table only through tableRef. */
const countVia = (m: Pick<TableMeta, 'schema' | 'physicalName' | 'schemaVersion'> & { table: { id: string } }) =>
  async (tx: Parameters<Parameters<DbService['withTenant']>[1]>[0]): Promise<number> => {
    const { rel, guard } = tableRef(m);
    return Number((await sql<{ n: string }>`select count(*)::int n from ${rel} where ${guard}`.execute(tx)).rows[0].n);
  };

describe('[tables] schema_version: DDL bumps it', () => {
  test('a new table starts at 1; add column, delete column, in-place type change each raise it by exactly 1', async () => {
    const tbl = await newTable([]);
    expect(await version(tbl.id)).toBe(1);
    const add = await as('bob').post(`/v1/tables/${tbl.id}/columns`).send(colReq('text', { key: 'a' }));
    expect(add.status).toBe(201);
    expect(await version(tbl.id)).toBe(2);
    const retype = await as('bob').post(`/v1/columns/${(add.body as ColumnDTO).id}/change-type`).send({ type: 'long_text', dryRun: false });
    expect(retype.status).toBe(200);
    expect(await version(tbl.id)).toBe(3);
    expect((await as('bob').delete(`/v1/columns/${(add.body as ColumnDTO).id}`)).status).toBe(204);
    expect(await version(tbl.id)).toBe(4);
  });

  test('options, required and unique changes and label edits do not bump it', async () => {
    const tbl = await newTable([colReq('text', { key: 'a' }), colReq('single_select', { key: 's' })]);
    const before = await version(tbl.id);
    const a = tbl.columns.find((c) => c.key === 'a') as ColumnDTO;
    const s = tbl.columns.find((c) => c.key === 's') as ColumnDTO;
    expect((await as('bob').put(`/v1/columns/${a.id}/unique`).send({ value: true })).status).toBe(200);
    expect((await as('bob').put(`/v1/columns/${a.id}/required`).send({ value: true })).status).toBe(200);
    expect((await as('bob').patch(`/v1/columns/${a.id}`).send({ label: 'Renamed' })).status).toBe(200);
    expect((await as('bob').put(`/v1/columns/${s.id}/options`).send({ choices: [{ value: 'x', label: 'X' }] })).status).toBeLessThan(300);
    expect(await version(tbl.id)).toBe(before);
  });

  test('purging a deleted column does not bump it (the delete already did)', async () => {
    const { runMaintenanceJobs } = await import('../support/jobs');
    const tbl = await newTable([colReq('text', { key: 'a' }), colReq('text', { key: 'b' })]);
    const a = tbl.columns.find((c) => c.key === 'a') as ColumnDTO;
    expect((await as('bob').delete(`/v1/columns/${a.id}`)).status).toBe(204);
    const afterDelete = await version(tbl.id);
    const physical = (await adminSql<{ physical_name: string }>(`select physical_name from public.data_columns where id = $1`, [a.id]))[0].physical_name;
    const present = async (): Promise<number> =>
      (await adminSql(`select 1 from information_schema.columns where table_name = (select physical_name from public.data_tables where id = $1) and column_name = $2`, [tbl.id, physical])).length;
    expect(await present()).toBe(1);
    await runMaintenanceJobs(t);
    expect(await present()).toBe(0); // really purged
    expect(await version(tbl.id)).toBe(afterDelete);
  });

  test('the shadow-column swap bumps once', async () => {
    const { TypeChangeConfig } = await import('../../src/modules/tables/ddl/type-backfill.consumer');
    const { runMaintenanceJobs } = await import('../support/jobs');
    t.app.get(TypeChangeConfig).warnRows = 3;
    try {
      const tbl = await newTable([colReq('text', { key: 'qty' })]);
      const qty = tbl.columns.find((c) => c.key === 'qty') as ColumnDTO;
      for (let i = 1; i <= 5; i++) expect((await as('bob').post(`/v1/tables/${tbl.id}/rows`).send({ values: { qty: String(i) } })).status).toBe(201);
      const v0 = await version(tbl.id);
      const start = await as('bob').post(`/v1/columns/${qty.id}/change-type`).send({ type: 'number', dryRun: false });
      expect(start.body.warnings).toContain('backfill_queued');
      expect(await version(tbl.id)).toBe(v0 + 1); // the shadow create
      await runMaintenanceJobs(t);
      expect(await version(tbl.id)).toBe(v0 + 2); // the swap
    } finally {
      t.app.get(TypeChangeConfig).warnRows = 100_000;
    }
  });
});

describe('[tables] schema_version: the aborted backfill', () => {
  test('a non-convertible value written during the backfill aborts the swap: the abort bumps once more', async () => {
    const { TypeChangeConfig } = await import('../../src/modules/tables/ddl/type-backfill.consumer');
    const { runMaintenanceJobs } = await import('../support/jobs');
    t.app.get(TypeChangeConfig).warnRows = 3;
    try {
      const tbl = await newTable([colReq('text', { key: 'qty' })]);
      const qty = tbl.columns.find((c) => c.key === 'qty') as ColumnDTO;
      const ids: string[] = [];
      for (let i = 1; i <= 5; i++) ids.push(((await as('bob').post(`/v1/tables/${tbl.id}/rows`).send({ values: { qty: String(i) } })).body as { id: string }).id);
      const v0 = await version(tbl.id);
      expect((await as('bob').post(`/v1/columns/${qty.id}/change-type`).send({ type: 'number', dryRun: false })).body.warnings).toContain('backfill_queued');
      expect(await version(tbl.id)).toBe(v0 + 1); // the shadow create
      expect((await as('bob').patch(`/v1/tables/${tbl.id}/rows/${ids[0]}`).send({ values: { qty: 'seven' }, expectedVersion: 1 })).status).toBe(200);
      await runMaintenanceJobs(t);
      expect(await version(tbl.id)).toBe(v0 + 2); // the abort drops the shadow column
    } finally {
      t.app.get(TypeChangeConfig).warnRows = 100_000;
    }
  });
});

describe('[tables] schema_version: the tableRef guard and withMeta', () => {
  test('the catalog loads schemaVersion; a statement built with it passes, with a stale one raises WB001', async () => {
    const tbl = await newTable();
    const meta = await runner((tx) => catalog.load(tx, tbl.id, { workspaceId: ws }));
    expect(meta.schemaVersion).toBe(await version(tbl.id));
    expect(await runner(countVia(meta))).toBe(0);
    await expect(runner(countVia({ ...meta, schemaVersion: meta.schemaVersion - 1 }))).rejects.toMatchObject({ code: 'WB001' });
  });

  test('a missing table raises the same WB001 (no probing)', async () => {
    const tbl = await newTable();
    const meta = await runner((tx) => catalog.load(tx, tbl.id, { workspaceId: ws }));
    await expect(runner(countVia({ ...meta, table: { id: '00000000-0000-4000-8000-000000000000' } }))).rejects.toMatchObject({ code: 'WB001' });
  });

  test('the guard needs READ COMMITTED: repeatable read raises WB002', async () => {
    const tbl = await newTable();
    const c = await adminClient();
    try {
      await c.query('begin isolation level repeatable read');
      await expect(c.query(`select private.assert_schema_version($1::uuid, 1)`, [tbl.id])).rejects.toMatchObject({ code: 'WB002' });
    } finally {
      await c.query('rollback').catch(() => undefined);
      c.release();
    }
  });

  test('stale version -> withMeta reloads, retries once and succeeds', async () => {
    const tbl = await newTable();
    let attempts = 0;
    const n = await catalog.withMeta(runner, [tbl.id], async (tx, metas) => {
      attempts++;
      if (attempts === 1) await adminSql(`update public.data_tables set schema_version = schema_version + 1 where id = $1`, [tbl.id]); // DDL commits after the load
      return countVia(metas.get(tbl.id) as TableMeta)(tx);
    }, { workspaceId: ws });
    expect(attempts).toBe(2);
    expect(n).toBe(0);
  });

  test('persistent mismatch -> 409 schema_changed after exactly one retry', async () => {
    const tbl = await newTable();
    let attempts = 0;
    const err = await catalog
      .withMeta(runner, [tbl.id], async (tx, metas) => {
        attempts++;
        const m = metas.get(tbl.id) as TableMeta;
        return countVia({ ...m, schemaVersion: m.schemaVersion - 1 })(tx);
      }, { workspaceId: ws })
      .catch((e) => e);
    expect(attempts).toBe(2);
    expect(err).toBeInstanceOf(PlatformError);
    expect(err).toMatchObject({ code: 'schema_changed', status: 409 });
  });

  test('another error is not retried', async () => {
    const tbl = await newTable();
    let attempts = 0;
    await expect(
      catalog.withMeta(runner, [tbl.id], async () => {
        attempts++;
        throw new PlatformError('forbidden', 'no');
      }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    expect(attempts).toBe(1);
  });

  const bump = (id: string): Promise<unknown> => adminSql(`update public.data_tables set schema_version = schema_version + 1 where id = $1`, [id]);
  const pgError = (code: string): Error => Object.assign(new Error(`pg ${code}`), { code, severity: 'ERROR' });

  test('a 42703 with an unmoved version is NOT retried: the original error propagates', async () => {
    const tbl = await newTable();
    let attempts = 0;
    const err = await catalog
      .withMeta(runner, [tbl.id], async (tx, metas) => {
        attempts++;
        await sql`select no_such_column from ${tableRef(metas.get(tbl.id) as TableMeta).rel}`.execute(tx);
        return 'ok';
      })
      .catch((e) => e);
    expect(attempts).toBe(1);
    expect(err).toMatchObject({ code: '42703' });
    expect(err).not.toBeInstanceOf(PlatformError);
  });

  test('a 42P01 with an unmoved version is NOT retried either', async () => {
    const tbl = await newTable();
    let attempts = 0;
    const err = await catalog
      .withMeta(runner, [tbl.id], async (tx) => {
        attempts++;
        await sql`select 1 from public.no_such_table_${sql.raw('x')}`.execute(tx);
        return 'ok';
      })
      .catch((e) => e);
    expect(attempts).toBe(1);
    expect(err).toMatchObject({ code: '42P01' });
  });

  test.each(['22P02', '42883', '42804', '42703', '42P01'])('version moved + %s -> retried once (the version moved, the SQLSTATE is not the signal)', async (code) => {
    const tbl = await newTable();
    let attempts = 0;
    const r = await catalog.withMeta(runner, [tbl.id], async () => {
      attempts++;
      if (attempts === 1) {
        await bump(tbl.id);
        throw pgError(code);
      }
      return 'ok';
    });
    expect(r).toBe('ok');
    expect(attempts).toBe(2);
  });

  test('fn throwing PlatformError schema_changed (RowWriter / mapPgError) is retried once', async () => {
    const tbl = await newTable();
    let attempts = 0;
    const r = await catalog.withMeta(runner, [tbl.id], async () => {
      attempts++;
      if (attempts === 1) throw new PlatformError('schema_changed', 'This table changed while your write was waiting');
      return 'ok';
    });
    expect(r).toBe('ok');
    expect(attempts).toBe(2);
  });

  test('a persistent schema_changed / moving version -> 409 with no detail, after one retry', async () => {
    const tbl = await newTable();
    let attempts = 0;
    const err = await catalog
      .withMeta(runner, [tbl.id], async () => {
        attempts++;
        await bump(tbl.id);
        throw pgError('22P02');
      })
      .catch((e) => e);
    expect(attempts).toBe(2);
    expect(err).toBeInstanceOf(PlatformError);
    const rendered = render(err);
    expect(rendered.status).toBe(409);
    expect(rendered.body.code).toBe('schema_changed');
    expect(rendered.body.details).toBeUndefined();
    expect((err as PlatformError).details).toBeUndefined();
  });

  test('a zero-match UPDATE still evaluates the guard (stale -> WB001; fresh -> 0 rows)', async () => {
    const tbl = await newTable();
    const meta = await toTableMeta(tbl);
    const upd = (m: TableMeta) => async (tx: Parameters<Parameters<DbService['withTenant']>[1]>[0]) => {
      const { rel } = tableRef(m);
      return (await sql`update ${rel} set updated_at = updated_at where ${guards(m)} and id = gen_random_uuid()`.execute(tx)).numAffectedRows;
    };
    expect(await runner(upd(meta))).toBe(0n);
    await expect(runner(upd({ ...meta, schemaVersion: meta.schemaVersion - 1 }))).rejects.toMatchObject({ code: 'WB001' });
  });
});

describe('[tables] schema_version: each DDL entry point bumps exactly once, after the DDL', () => {
  let events: string[] = [];
  let runSpy: jest.SpyInstance;
  const bumpMock = schemaVersionModule.bumpSchemaVersion as jest.MockedFunction<typeof schemaVersionModule.bumpSchemaVersion>;
  const actualBump = jest.requireActual('../../src/modules/tables/ddl/schema-version').bumpSchemaVersion as typeof schemaVersionModule.bumpSchemaVersion;
  beforeEach(() => {
    events = [];
    bumpMock.mockImplementation((...a) => (events.push('bump'), actualBump(...a)));
    const ddl = t.app.get(DdlExecutor);
    const realRun = ddl.run.bind(ddl);
    runSpy = jest.spyOn(ddl, 'run').mockImplementation((...a) => (events.push('ddl'), realRun(...a)));
  });
  afterEach(() => {
    bumpMock.mockImplementation(actualBump);
    runSpy.mockRestore();
  });
  const bumps = (): number => events.filter((e) => e === 'bump').length;
  /** Exactly one bump, DDL ran before it, and the bump is the last event. */
  const expectOneBumpAfterDdl = (): void => {
    expect(bumps()).toBe(1);
    expect(events.indexOf('ddl')).toBeGreaterThanOrEqual(0);
    expect(events.indexOf('ddl')).toBeLessThan(events.indexOf('bump'));
    expect(events[events.length - 1]).toBe('bump');
  };

  test('addColumn', async () => {
    const tbl = await newTable([]);
    events = [];
    expect((await as('bob').post(`/v1/tables/${tbl.id}/columns`).send(colReq('text', { key: 'a' }))).status).toBe(201);
    expectOneBumpAfterDdl();
  });

  test('deleteColumn (the bump is the catalog change; the physical drop is the purge job)', async () => {
    const tbl = await newTable([colReq('text', { key: 'a' })]);
    events = [];
    expect((await as('bob').delete(`/v1/columns/${(tbl.columns.find((c) => c.key === 'a') as ColumnDTO).id}`)).status).toBe(204);
    expect(bumps()).toBe(1);
  });

  test('in-place type change', async () => {
    const tbl = await newTable([colReq('text', { key: 'a' })]);
    events = [];
    expect((await as('bob').post(`/v1/columns/${(tbl.columns.find((c) => c.key === 'a') as ColumnDTO).id}/change-type`).send({ type: 'long_text', dryRun: false })).status).toBe(200);
    expectOneBumpAfterDdl();
  });

  test('shadow create, swap and abort bump once each', async () => {
    const { TypeChangeConfig } = await import('../../src/modules/tables/ddl/type-backfill.consumer');
    const { runMaintenanceJobs } = await import('../support/jobs');
    t.app.get(TypeChangeConfig).warnRows = 3;
    try {
      const mk = async (): Promise<{ tbl: TableDTO; qty: ColumnDTO; ids: string[] }> => {
        const tbl = await newTable([colReq('text', { key: 'qty' })]);
        const ids: string[] = [];
        for (let i = 1; i <= 5; i++) ids.push(((await as('bob').post(`/v1/tables/${tbl.id}/rows`).send({ values: { qty: String(i) } })).body as { id: string }).id);
        return { tbl, qty: tbl.columns.find((c) => c.key === 'qty') as ColumnDTO, ids };
      };
      // swap
      const a = await mk();
      events = [];
      expect((await as('bob').post(`/v1/columns/${a.qty.id}/change-type`).send({ type: 'number', dryRun: false })).body.warnings).toContain('backfill_queued');
      expectOneBumpAfterDdl(); // shadow create
      events = [];
      await runMaintenanceJobs(t);
      expectOneBumpAfterDdl(); // swap
      // abort
      const b = await mk();
      expect((await as('bob').post(`/v1/columns/${b.qty.id}/change-type`).send({ type: 'number', dryRun: false })).body.warnings).toContain('backfill_queued');
      expect((await as('bob').patch(`/v1/tables/${b.tbl.id}/rows/${b.ids[0]}`).send({ values: { qty: 'seven' }, expectedVersion: 1 })).status).toBe(200);
      events = [];
      await runMaintenanceJobs(t);
      expectOneBumpAfterDdl(); // abort
    } finally {
      t.app.get(TypeChangeConfig).warnRows = 100_000;
    }
  });

  test('#ensureRuleIssues (a table check adds _rule_issues) bumps; setRequired / setUnique / options / label never do', async () => {
    const tbl = await newTable([colReq('number', { key: 'a' })]);
    const a = tbl.columns.find((c) => c.key === 'a') as ColumnDTO;
    events = [];
    expect((await as('bob').put(`/v1/columns/${a.id}/required`).send({ value: true })).status).toBe(200);
    expect((await as('bob').put(`/v1/columns/${a.id}/unique`).send({ value: true })).status).toBe(200);
    expect((await as('bob').patch(`/v1/columns/${a.id}`).send({ label: 'L' })).status).toBe(200);
    expect(bumps()).toBe(0);
    const before = await version(tbl.id);
    const rule = await as('alice').post(`/v1/workspaces/${ws}/rules`).send({ key: 'positive', name: 'positive', kind: 'expression' });
    expect(rule.status).toBe(201);
    const ruleId = (rule.body as { rule: { id: string } }).rule.id;
    const body = { inputs: { val: { type: 'number', required: true } }, params: {}, body: { '>': [{ var: 'val' }, 0] }, output: { type: 'boolean' }, tests: [{ name: 'one', input: { val: 1 }, expect: true }] };
    expect((await as('alice').put(`/v1/workspaces/${ws}/rules/${ruleId}/draft`).send(body)).status).toBe(200);
    expect((await as('alice').post(`/v1/workspaces/${ws}/rules/${ruleId}/publish`).send({ effectiveFrom: '2020-01-01' })).status).toBe(201);
    events = [];
    const before2 = await version(tbl.id);
    const withChecks = await as('bob')
      .patch(`/v1/tables/${tbl.id}`)
      .send({ checks: [{ key: 'p_pos', label: 'a positive', rule: 'positive', severity: 'warn', message: 'must be above 0', columns: ['a'], inputs: { val: { column: 'a' } } }] });
    expect(withChecks.status).toBe(200);
    expect(bumps()).toBe(1);
    expect(await version(tbl.id)).toBe(before2 + 1);
  });
});

describe('[tables] schema_version: RowWriter', () => {
  test('a write with a stale meta -> 409 schema_changed; with a fresh meta it succeeds', async () => {
    const tbl = await newTable();
    const rows = t.app.get(RowWriter);
    const fresh = await toTableMeta(tbl);
    await adminSql(`update public.data_tables set schema_version = schema_version + 1 where id = $1`, [tbl.id]);
    const err = await db.withTenant(ctx, (tx) => rows.write(tx, fresh, null, { name: 'x' }, 'api', actor)).catch((e) => e);
    expect(err).toMatchObject({ code: 'schema_changed', status: 409 });
    const ok = await db.withTenant(ctx, async (tx) => rows.write(tx, await toTableMeta(tbl), null, { name: 'x' }, 'api', actor));
    expect(ok.values).toMatchObject({ name: 'x' });
  });
});
