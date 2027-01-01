import { randomUUID } from 'node:crypto';
import { ErrorEnvelopeSchema, ReportDTOSchema, type ReportDefinition, type TableMeta } from '@wb/types';
import { Pool } from 'pg';
import { definitionHash, type ResolvedDefinition } from '../../src/modules/reports/definition';
import { ReportBuilder } from '../../src/modules/reports/report-builder';
import { ReportCompiler, type CompiledReport } from '../../src/modules/reports/compiler/report-compiler';
import { ReportPool } from '../../src/modules/reports/report-pool';
import { JOBS_CONFIG, type JobsConfig } from '../../src/modules/jobs/jobs.config';
import { createTestApp, type TestApp } from '../support/app';
import { adminClient, adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, grantPermissionRole, makeRowsBulk, makeTable, makeWorkspace, toTableMeta } from '../support/factories';
import { as } from '../support/http';
import { drainQueue } from '../support/jobs';

// A small test-local compiler (Task 20's is not on this branch): count(*) per dimension over the source table's live rows.
// It reads the names from the TableMeta it is given, never from a hardcoded physical name.
let sleepSeconds = 0; // makes the populate step slow
let fakeBlanked: CompiledReport['blanked']; // the blanking the fake build claims to be made with
const fakeCompiler: Pick<ReportCompiler, 'compile'> = {
  compile(def: ResolvedDefinition, metas): CompiledReport {
    const meta = metas.get(def.source.tableId) as TableMeta;
    const phys = (id: string): string => {
      const c = [...meta.columnsByKey.values()].find((x) => x.id === id);
      if (!c) throw new Error(`fake compiler: unknown column ${id}`);
      return c.physicalName;
    };
    const dims = def.dimensions.map((d) => `"${phys(d.ref)}" as "${d.key}"`);
    const group = def.dimensions.length ? ` group by ${def.dimensions.map((_d, i) => i + 1).join(', ')}` : '';
    const selectSql = `select ${[...dims, 'count(*)::bigint as "n"'].join(', ')} from "${meta.schema}"."${meta.physicalName}"${sleepSeconds ? `, (select pg_sleep(${sleepSeconds})) z` : ''} where archived_at is null${group}`;
    return { selectSql, dimensionColumns: def.dimensions.map((d) => d.key), measureColumns: ['n'], helperColumns: [], relations: [`${meta.schema}.${meta.physicalName}`], ...(fakeBlanked ? { blanked: fakeBlanked } : {}) };
  },
};

const enable = (ws: string) =>
  adminSql(`update public.workspaces set settings = jsonb_set(coalesce(settings, '{}'::jsonb), '{reports}', '{"enabled":true}'::jsonb) where id = $1`, [ws]);

const def = (over: Partial<ReportDefinition> = {}): ReportDefinition => ({
  version: 1,
  source: { kind: 'table', table: 'trips' },
  joins: [],
  filters: [],
  dimensions: [
    { key: 'hub', label: 'Hub', ref: 'hub' },
    { key: 'grade', label: 'Grade', ref: 'grade' },
  ],
  measures: [{ key: 'n', label: 'N', fn: 'count' }],
  ...over,
});

describe('[reports] build, atomic swap, wrapper view and drop', () => {
  let t: TestApp;
  let ws: string;
  let schema: string;
  let meta: TableMeta;
  let builder: ReportBuilder;
  let reports: ReportPool;
  let n = 0;
  const key = () => `rep_${Date.now().toString(36)}_${n++}`.slice(0, 40).replace(/_$/, 'x');
  const err = (r: { body: unknown }) => ErrorEnvelopeSchema.parse(r.body);
  const objects = async (k: string) =>
    (await adminSql<{ relname: string }>(`select c.relname from pg_class c join pg_namespace s on s.oid = c.relnamespace where s.nspname = $1 and c.relname like $2 order by 1`, [schema, `r\\_${k}%`])).map((r) => r.relname);
  const reportRow = async (id: string) =>
    (await adminSql<{ status: string; live_hash: string | null; live_definition: unknown; deleted_at: string | null; failures_in_row: number; last_refresh_rows: string | null; definition: ResolvedDefinition }>(
      `select status, live_hash, live_definition, deleted_at, failures_in_row, last_refresh_rows, definition from public.reports where id = $1`, [id]))[0];
  const refreshes = (id: string) =>
    adminSql<{ id: string; status: string; trigger: string; error: { code: string } | null; rows: string | null }>(
      `select id, status, trigger, error, rows from public.report_refreshes where report_id = $1 order by created_at, id`, [id]);
  const create = async (k: string, d: ReportDefinition = def()) => {
    const r = await as('bob').post(`/v1/workspaces/${ws}/reports`).send({ key: k, name: k, definition: d });
    expect(r.status).toBe(201);
    return ReportDTOSchema.parse(r.body);
  };
  const build = async (id: string) => {
    const r = await as('bob').post(`/v1/reports/${id}/build`).send();
    expect(r.status).toBe(202);
    return (r.body as { refreshId: string }).refreshId;
  };
  const buildAndRun = async (k: string, d?: ReportDefinition) => {
    const rep = await create(k, d);
    const refreshId = await build(rep.id);
    await drainQueue('wb_maintenance');
    return { id: rep.id, refreshId };
  };
  /** One query as `wb_app` with the given user's claims; rolled back. */
  const asApp = async <T>(user: string | null, fn: (q: (text: string) => Promise<{ rows: Record<string, unknown>[] }>) => Promise<T>): Promise<T> => {
    const c = await adminClient();
    try {
      await c.query('begin');
      await c.query(`set local role wb_app`);
      await c.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify(user ? { sub: user, role: 'authenticated' } : {})]);
      return await fn((text) => c.query(text));
    } finally {
      await c.query('rollback').catch(() => undefined);
      c.release();
    }
  };
  const memberId = async (): Promise<string> =>
    (await adminSql<{ user_id: string }>(`select user_id from public.workspace_members where workspace_id = $1 and status = 'active' order by user_id limit 1`, [ws]))[0].user_id;

  beforeAll(async () => {
    t = await createTestApp({ providers: [{ provide: ReportCompiler, useValue: fakeCompiler }] });
    ws = (await makeWorkspace('alice', { bob: 'member', carol: 'member' })).id;
    await grantPermissionRole(ws, 'bob', 'reports_mgr', ['manage_reports']);
    await enable(ws);
    const trips = await makeTable(ws, 'alice', 'trips', [colReq('text', { key: 'hub' }), colReq('text', { key: 'grade' }), colReq('number', { key: 'km' })]);
    meta = await toTableMeta(trips);
    schema = meta.schema;
    await makeRowsBulk(meta, 300);
    const hubCol = meta.columnsByKey.get('hub')?.physicalName as string;
    await adminSql(`update "${schema}"."${meta.physicalName}" set "${hubCol}" = null where id in (select id from "${schema}"."${meta.physicalName}" order by id limit 12)`);
    builder = t.app.get(ReportBuilder);
    reports = new ReportPool({ DATABASE_URL_DDL: (process.env.DATABASE_URL_DDL ?? process.env.DATABASE_URL_DIRECT) as string });
  });
  afterAll(async () => {
    await reports?.end();
    await dropCreatedWorkspaces();
    await t?.close();
  });
  afterEach(() => {
    sleepSeconds = 0;
    fakeBlanked = undefined;
    builder.config.maxRows = 5_000_000;
    builder.hooks = {};
  });

  test('a schedule set while the build runs starts when the build finishes: next_refresh_at is not left null', async () => {
    const rep = await create(key());
    await build(rep.id);
    expect((await reportRow(rep.id)).status).toBe('building');
    const put = await as('bob').put(`/v1/reports/${rep.id}/schedule`).send({ cron: '0 7 * * *', refreshOnChange: false });
    expect(put.status).toBe(200);
    const before = (await adminSql<{ next_refresh_at: string | null }>(`select next_refresh_at from public.reports where id = $1`, [rep.id]))[0];
    expect(before.next_refresh_at).toBeNull(); // a report that is not built has no next run yet
    await drainQueue('wb_maintenance');
    const after = (await adminSql<{ status: string; next_refresh_at: Date | null }>(`select status, next_refresh_at from public.reports where id = $1`, [rep.id]))[0];
    expect(after.status).toBe('ready');
    expect(after.next_refresh_at).not.toBeNull();
    expect(after.next_refresh_at!.getTime()).toBeGreaterThan(Date.now());
  });

  test('POST build queues a build_report job; the job creates, populates, swaps and marks the report ready', async () => {
    const k = key();
    const rep = await create(k);
    const first = await build(rep.id);
    expect(await build(rep.id)).toBe(first); // a build already queued: the same refresh
    expect((await reportRow(rep.id)).status).toBe('building');
    await drainQueue('wb_maintenance');

    const row = await reportRow(rep.id);
    expect(row.status).toBe('ready');
    expect(row.live_hash).toBe(definitionHash(row.definition));
    expect(row.live_definition).toEqual(row.definition);
    expect(Number(row.last_refresh_rows)).toBeGreaterThan(0);
    expect(await refreshes(rep.id)).toEqual([expect.objectContaining({ id: first, trigger: 'build', status: 'succeeded' })]);
    // §7.1 objects: matview, unique index, one extra index (the second dimension), the wrapper view; no build-time leftovers
    expect(await objects(k)).toEqual([`r_${k}`, `r_${k}__i1`, `r_${k}__u`, `r_${k}__v`]);
    const owner = await adminSql<{ o: string }>(`select matviewowner o from pg_matviews where schemaname = $1 and matviewname = $2`, [schema, `r_${k}`]);
    expect(owner[0].o).toBe('wb_ddl');
    expect(Number((await adminSql<{ n: string }>(`select count(*) n from "${schema}"."r_${k}"`))[0].n)).toBe(Number(row.last_refresh_rows));
    const audit = await adminSql<{ n: string }>(`select count(*) n from public.audit_log where workspace_id = $1 and action = 'report.build' and target_id = $2`, [ws, rep.id]);
    expect(audit[0].n).toBe('1');

    // PUT never changes status; the draft now differs from what was built
    const put = await as('bob').put(`/v1/reports/${rep.id}/definition`).send({ definition: def({ dimensions: [{ key: 'hub', label: 'Hub', ref: 'hub' }] }), lockVersion: 0 });
    expect(put.status).toBe(200);
    const after = ReportDTOSchema.parse((await as('bob').get(`/v1/reports/${rep.id}`)).body);
    expect(after).toMatchObject({ status: 'ready', draftDiffers: true, liveHash: row.live_hash });
  });

  test('GET sql returns the SELECT and the DDL; build and sql need manage_reports and the flag', async () => {
    const k = key();
    const rep = await create(k);
    const r = await as('bob').get(`/v1/reports/${rep.id}/sql`);
    expect(r.status).toBe(200);
    const text = (r.body as { sql: string }).sql;
    expect(text).toContain(`from "${schema}"."${meta.physicalName}"`);
    expect(text).toContain(`create materialized view "${schema}"."r_${k}__n"`);
    expect(text).toContain('nulls not distinct');
    expect(text).toContain(`private.is_member('${ws}'::uuid)`);
    for (const [m, p] of [['get', `/v1/reports/${rep.id}/sql`], ['post', `/v1/reports/${rep.id}/build`]] as const) {
      const c = await as('carol')[m](p).send();
      expect([p, c.status, err(c).code]).toEqual([p, 403, 'missing_permission']);
    }
    await adminSql(`update public.workspaces set settings = jsonb_set(settings, '{reports,enabled}', 'false') where id = $1`, [ws]);
    try {
      expect((await as('bob').get(`/v1/reports/${rep.id}/sql`)).status).toBe(404);
      expect((await as('bob').post(`/v1/reports/${rep.id}/build`).send()).status).toBe(404);
    } finally {
      await enable(ws);
    }
  });

  test('[security] wall: wb_app cannot select r_<key>; r_<key>__v gives a member the rows and a non-member none, with a One-Time Filter', async () => {
    const k = key();
    await buildAndRun(k);
    const member = await memberId();
    await asApp(member, async (q) => {
      await expect(q(`select count(*) from "${schema}"."r_${k}"`)).rejects.toMatchObject({ code: '42501' });
    });
    await asApp(member, async (q) => expect(Number((await q(`select count(*) n from "${schema}"."r_${k}__v"`)).rows[0].n)).toBeGreaterThan(0));
    for (const stranger of [randomUUID(), null]) {
      await asApp(stranger, async (q) => {
        expect(Number((await q(`select count(*) n from "${schema}"."r_${k}__v"`)).rows[0].n)).toBe(0);
        const plan = (await q(`explain select * from "${schema}"."r_${k}__v"`)).rows.map((r) => r['QUERY PLAN']).join('\n');
        expect(plan).toContain('One-Time Filter');
      });
    }
    await asApp(member, async (q) => {
      await expect(q(`insert into "${schema}"."r_${k}__v" select * from "${schema}"."r_${k}__v"`)).rejects.toThrow();
    });
  });

  test('[reports] concurrent refresh with NULL dimensions succeeds inside the report transaction (and the build populated first)', async () => {
    const k = key();
    await buildAndRun(k);
    const nulls = Number((await adminSql<{ n: string }>(`select count(*) n from "${schema}"."r_${k}" where hub is null`))[0].n);
    expect(nulls).toBeGreaterThan(0);
    // a concurrent refresh needs a unique index: the build's `__u`, NULLS NOT DISTINCT, on plain columns
    const idx = await adminSql<{ def: string }>(`select pg_get_indexdef(indexrelid) def from pg_index where indexrelid = $1::regclass`, [`"${schema}"."r_${k}__u"`]);
    expect(idx[0].def).toContain('NULLS NOT DISTINCT');
    await reports.withSession(ws, async (s) => {
      await s.query(`refresh materialized view concurrently "${schema}"."r_${k}"`);
      await s.query(`analyze "${schema}"."r_${k}"`);
    });
    expect(Number((await adminSql<{ n: string }>(`select count(*) n from "${schema}"."r_${k}" where hub is null`))[0].n)).toBe(nulls);
  });

  test('[reports] an unpopulated view is refused for CONCURRENTLY, but CREATE INDEX on a WITH NO DATA view succeeds', async () => {
    const k = key();
    const rel = `"${schema}"."r_${k}__t"`;
    try {
      await adminSql(`create materialized view ${rel} as select 1::int as a with no data`);
      await adminSql(`create unique index "r_${k}__tu" on ${rel} (a) nulls not distinct`);
      await expect(adminSql(`refresh materialized view concurrently ${rel}`)).rejects.toMatchObject({ code: '0A000' });
      await adminSql(`refresh materialized view ${rel}`);
      await adminSql(`refresh materialized view concurrently ${rel}`);
    } finally {
      await adminSql(`drop materialized view if exists ${rel}`);
    }
  });

  test('[reports] swap under load: readers see only the old or the new rows, never an error', async () => {
    const k = key();
    const { id } = await buildAndRun(k);
    const readers = new Pool({ connectionString: process.env.DATABASE_URL_DIRECT, max: 3 });
    const member = await memberId();
    const oldCount = Number((await adminSql<{ n: string }>(`select count(*) n from "${schema}"."r_${k}"`))[0].n);
    // one fewer group: the rebuilt view has oldCount - 1 rows
    const hubCol = meta.columnsByKey.get('hub')?.physicalName as string;
    const rel = `"${schema}"."${meta.physicalName}"`;
    await adminSql(`update ${rel} set archived_at = now() where id = (select id from ${rel} where archived_at is null order by id desc limit 1)`);
    const newCount = Number((await adminSql<{ n: string }>(`select count(*) n from (select "${hubCol}", (select 1) from ${rel} where archived_at is null group by "${hubCol}", "${meta.columnsByKey.get('grade')?.physicalName}") x`))[0].n);
    expect(newCount).not.toBe(oldCount);
    let stop = false;
    const seen = new Set<number>();
    const errors: string[] = [];
    const loop = async () => {
      while (!stop) {
        const c = await readers.connect();
        try {
          await c.query('begin');
          await c.query('set local role wb_app');
          await c.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: member, role: 'authenticated' })]);
          seen.add(Number((await c.query(`select count(*) n from "${schema}"."r_${k}__v"`)).rows[0].n));
        } catch (e) {
          errors.push((e as Error).message);
        } finally {
          await c.query('rollback').catch(() => undefined);
          c.release();
        }
      }
    };
    const running = [loop(), loop(), loop()];
    try {
      for (let i = 0; i < 200 && !seen.has(oldCount); i++) await new Promise((r) => setTimeout(r, 25));
      await build(id);
      await drainQueue('wb_maintenance');
    } finally {
      stop = true;
      await Promise.all(running);
      await readers.end();
    }
    expect([errors, [...seen], oldCount, newCount]).toEqual([[], expect.anything(), oldCount, newCount]);
    expect([...seen].every((c) => c === oldCount || c === newCount)).toBe(true);
    expect([...seen]).toContain(oldCount);
    expect(Number((await adminSql<{ n: string }>(`select count(*) n from "${schema}"."r_${k}"`))[0].n)).toBe(newCount);
    expect(await objects(k)).toEqual([`r_${k}`, `r_${k}__i1`, `r_${k}__u`, `r_${k}__v`]);
    await adminSql(`update ${rel} set archived_at = null where archived_at is not null`);
  });

  test('[reports] the swap writes built_blank with the view in one transaction; a failed swap leaves it; a build without blanking clears it', async () => {
    const built = async (id: string) => (await adminSql<{ b: unknown }>(`select built_blank b from public.reports where id = $1`, [id]))[0]!.b;
    const k = key();
    const { id } = await buildAndRun(k);
    expect(await built(id)).toBeNull();
    fakeBlanked = { k: 7, keys: ['n'] };
    await build(id);
    await drainQueue('wb_maintenance');
    expect(await built(id)).toEqual({ k: 7, keys: ['n'] });
    const holder = await adminClient();
    try {
      await holder.query('begin');
      await holder.query(`select 1 from "${schema}"."r_${k}__v" limit 1`); // the swap's drop waits for it and times out: the whole swap rolls back
      fakeBlanked = { k: 9, keys: ['n'] };
      const refreshId = await build(id);
      await drainQueue('wb_maintenance');
      expect((await refreshes(id)).find((x) => x.id === refreshId)).toMatchObject({ status: 'failed' });
    } finally {
      await holder.query('rollback');
      holder.release();
    }
    expect(await built(id)).toEqual({ k: 7, keys: ['n'] });
    fakeBlanked = undefined;
    await build(id);
    await drainQueue('wb_maintenance');
    expect(await built(id)).toBeNull();
  }, 120_000);

  test('[reports] a forced lock timeout on the swap keeps the old view live and the report ready', async () => {
    const k = key();
    const { id } = await buildAndRun(k);
    const before = await reportRow(id);
    const oldCount = Number((await adminSql<{ n: string }>(`select count(*) n from "${schema}"."r_${k}"`))[0].n);
    const holder = await adminClient();
    try {
      await holder.query('begin');
      await holder.query(`select 1 from "${schema}"."r_${k}__v" limit 1`); // ACCESS SHARE on the view: the swap's drop waits for it
      const refreshId = await build(id);
      await drainQueue('wb_maintenance');
      const f = (await refreshes(id)).find((x) => x.id === refreshId);
      expect(f).toMatchObject({ status: 'failed', error: expect.objectContaining({ code: 'ddl_lock_timeout' }) });
    } finally {
      await holder.query('rollback');
      holder.release();
    }
    const after = await reportRow(id);
    expect(after.status).toBe('ready'); // it still serves the old data
    expect(after.live_hash).toBe(before.live_hash);
    expect(Number((await adminSql<{ n: string }>(`select count(*) n from "${schema}"."r_${k}"`))[0].n)).toBe(oldCount);
    expect(await objects(k)).toEqual([`r_${k}`, `r_${k}__i1`, `r_${k}__u`, `r_${k}__v`]); // the build-time copies are gone
  }, 120_000);

  test('(b) a report deleted while its build runs: the swap re-checks under the row lock and recreates nothing', async () => {
    const k = key();
    const rep = await create(k);
    const refreshId = await build(rep.id);
    builder.hooks.beforeSwap = async () => void (await adminSql(`update public.reports set deleted_at = now() where id = $1`, [rep.id]));
    await drainQueue('wb_maintenance');
    expect(await objects(k)).toEqual([]);
    const row = await reportRow(rep.id);
    expect(row.live_hash).toBeNull();
    expect(row.status).not.toBe('ready');
    expect((await refreshes(rep.id)).find((x) => x.id === refreshId)?.status).not.toBe('succeeded');
  });

  test('(d) a build that finishes after the reaper failed its refresh writes nothing', async () => {
    const k = key();
    const rep = await create(k);
    const refreshId = await build(rep.id);
    builder.hooks.beforeSwap = async () =>
      void (await adminSql(`update public.report_refreshes set status = 'failed', finished_at = now(), error = '{"code":"refresh_stale","message":"reaped"}'::jsonb where id = $1`, [refreshId]));
    await drainQueue('wb_maintenance');
    expect(await objects(k)).toEqual([]);
    const row = await reportRow(rep.id);
    expect(row.live_hash).toBeNull();
    expect(row.status).not.toBe('ready');
    expect(row.failures_in_row).toBe(0);
    expect((await refreshes(rep.id))[0]).toMatchObject({ status: 'failed', error: { code: 'refresh_stale' } });
  });

  test('[reports] (e) a column deleted while the build runs is not published: the swap re-checks under lock', async () => {
    const k = key();
    const rep = await create(k);
    const refreshId = await build(rep.id);
    const hubId = meta.columnsByKey.get('hub')!.id;
    builder.hooks.beforeSwap = async () => void (await adminSql(`update public.data_columns set deleted_at = now() where id = $1`, [hubId]));
    try {
      await drainQueue('wb_maintenance');
    } finally {
      await adminSql(`update public.data_columns set deleted_at = null where id = $1`, [hubId]);
    }
    expect(await objects(k)).toEqual([]);
    const row = await reportRow(rep.id);
    expect(row.live_hash).toBeNull();
    expect(row.status).not.toBe('ready');
    expect((await refreshes(rep.id)).find((x) => x.id === refreshId)?.status).toBe('failed');
  });

  test('EXPLAIN estimate above the limit: POST build is 422 report_too_large and queues nothing; at the job it fails the refresh', async () => {
    const k = key();
    const rep = await create(k);
    builder.config.maxRows = 0;
    const r = await as('bob').post(`/v1/reports/${rep.id}/build`).send();
    expect(r.status).toBe(422);
    expect(err(r)).toMatchObject({ code: 'report_too_large', details: { limit: 0 } });
    expect(await refreshes(rep.id)).toEqual([]);
    expect((await reportRow(rep.id)).status).toBe('draft');

    builder.config.maxRows = 5_000_000;
    const refreshId = await build(rep.id);
    builder.config.maxRows = 0; // the table grew between the request and the job
    await drainQueue('wb_maintenance');
    expect((await refreshes(rep.id)).find((x) => x.id === refreshId)).toMatchObject({ status: 'failed', error: { code: 'report_too_large' } });
    expect(await objects(k)).toEqual([]);
    expect(await reportRow(rep.id)).toMatchObject({ status: 'failed', live_hash: null, failures_in_row: 1 });
  });

  test('delete drops r_<key>, __v and every build-time object before it sets deleted_at; no r_<key>% object is left', async () => {
    const k = key();
    const { id } = await buildAndRun(k);
    await adminSql(`create materialized view "${schema}"."r_${k}__n" as select 1::int as a with no data`); // a build that died half way
    await adminSql(`create unique index "r_${k}__nu" on "${schema}"."r_${k}__n" (a)`);
    expect((await objects(k)).length).toBeGreaterThan(4);
    const r = await as('bob').delete(`/v1/reports/${id}`);
    expect(r.status).toBe(204);
    expect(await objects(k)).toEqual([]);
    expect((await reportRow(id)).deleted_at).not.toBeNull();
    expect((await as('bob').get(`/v1/reports/${id}`)).status).toBe(404);
    // the key is free again
    await create(k);
  });

  test('(a) delete cancels a queued refresh and is refused with 409 while one runs', async () => {
    const k = key();
    const rep = await create(k);
    const refreshId = await build(rep.id); // queued
    await adminSql(`update public.report_refreshes set status = 'running', started_at = now() where id = $1`, [refreshId]);
    const busy = await as('bob').delete(`/v1/reports/${rep.id}`);
    expect(busy.status).toBe(409);
    expect(err(busy)).toMatchObject({ code: 'conflict', details: { reason: 'refresh_running', refreshId } });
    expect((await reportRow(rep.id)).deleted_at).toBeNull();

    await adminSql(`update public.report_refreshes set status = 'queued', started_at = null where id = $1`, [refreshId]);
    expect((await as('bob').delete(`/v1/reports/${rep.id}`)).status).toBe(204);
    expect((await refreshes(rep.id))[0]).toMatchObject({ status: 'skipped', error: { code: 'cancelled' } });
    await drainQueue('wb_maintenance'); // the queued job finds the refresh closed and does nothing
    expect(await objects(k)).toEqual([]);
  });

  test('a rebuild after the definition changed swaps in the new shape and live_hash follows', async () => {
    const k = key();
    const { id } = await buildAndRun(k);
    const first = await reportRow(id);
    const put = await as('bob').put(`/v1/reports/${id}/definition`).send({ definition: def({ dimensions: [{ key: 'hub', label: 'Hub', ref: 'hub' }] }), lockVersion: 0 });
    expect(put.status).toBe(200);
    await build(id);
    await drainQueue('wb_maintenance');
    const second = await reportRow(id);
    expect(second.live_hash).not.toBe(first.live_hash);
    expect(await objects(k)).toEqual([`r_${k}`, `r_${k}__u`, `r_${k}__v`]); // one dimension: no extra index
    const dto = ReportDTOSchema.parse((await as('bob').get(`/v1/reports/${id}`)).body);
    expect(dto).toMatchObject({ status: 'ready', draftDiffers: false });
  });

  test('[reports] a build that runs past the default visibility timeout still succeeds (perform deadline)', async () => {
    const config = t.app.get<JobsConfig>(JOBS_CONFIG);
    const saved = { vt: config.visibilityTimeoutSeconds };
    config.visibilityTimeoutSeconds = 6; // default perform deadline 1 s: the 4 s populate below would be abandoned without performTimeoutSeconds
    try {
      const k = key();
      const rep = await create(k);
      sleepSeconds = 4;
      const refreshId = await build(rep.id);
      await drainQueue('wb_maintenance');
      expect((await refreshes(rep.id)).find((x) => x.id === refreshId)?.status).toBe('succeeded');
      expect((await reportRow(rep.id)).status).toBe('ready');
      expect(await objects(k)).toEqual([`r_${k}`, `r_${k}__i1`, `r_${k}__u`, `r_${k}__v`]);
    } finally {
      config.visibilityTimeoutSeconds = saved.vt;
    }
  }, 60_000);
});
