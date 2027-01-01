import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from 'pg';
import { activateWorkspace, refreshViews, type ActivateDeps } from '../../src/cli/workspace-move/activate';
import { exportWorkspace } from '../../src/cli/workspace-move/export';
import { importWorkspace } from '../../src/cli/workspace-move/import';
import { fileSha256 } from '../../src/cli/workspace-move/manifest';
import { adminClient, adminSql } from '../support/db';
import { createTestApp, type TestApp } from '../support/app';
import { colReq, dataSchemaOf, dropCreatedWorkspaces, makeRowsBulk, makeTable, makeWorkspace, toTableMeta } from '../support/factories';

// (WXI-A1 to A5) `workspace-import activate` against a real database, as the owner login the CLI uses. The key check and the resume route are
// fakes (they need the Nest module and a platform server): what this proves is what only a database can: the owner can read a data schema
// it does not own, the view lookup works without `to_regclass`, the queued builds are real outbox rows, and the gates refuse before a write.
describe('[tenancy] workspace-import activate on a real database', () => {
  let t: TestApp;
  let root: string;
  let ws: string;
  let dir: string;
  let sha: string;
  let tableName: string;
  const ownerClient = async (): Promise<Client> => {
    const u = new URL(process.env.DATABASE_URL_DIRECT!);
    u.username = 'wb_owner';
    u.password = 'wb_owner_local';
    const c = new Client({ connectionString: u.toString() });
    await c.connect();
    return c;
  };
  const deps = (over: Partial<ActivateDeps> = {}): ActivateDeps & { resumed: number } => {
    const d: ActivateDeps & { resumed: number } = {
      resumed: 0,
      checkKeys: async () => ({ tried: 1, failed: [] }),
      resume: async () => {
        d.resumed++;
        await adminSql(`update public.workspaces set status = 'active' where id = $1`, [ws]);
        return 'active';
      },
      ...over,
    };
    return d;
  };
  const withOwner = async <T>(f: (c: Client) => Promise<T>): Promise<T> => {
    const c = await ownerClient();
    try {
      return await f(c);
    } finally {
      await c.end();
    }
  };
  const outbox = async (): Promise<number> =>
    Number((await adminSql<{ n: string }>(`select count(*) as n from public.queue_outbox where workspace_id = $1 and message ->> 'kind' = 'build_report'`, [ws]))[0]!.n);

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', {})).id;
    const [{ slug }] = (await adminSql<{ slug: string }>(`select slug from public.workspaces where id = $1`, [ws])) as [{ slug: string }];
    const table = await makeTable(ws, 'alice', 'accounts', [colReq('text', { key: 'code' })]);
    await makeRowsBulk(await toTableMeta(table), 5);
    await adminSql(`insert into private.workspace_keys (workspace_id, version, wrapped_dek, kek_name) values ($1, 1, '\\x0102030405', 'fixture-kek') on conflict do nothing`, [ws]);
    // two live reports (a live definition, status ready): `built` gets its materialized view after the import, `fresh` never has one
    const def = { version: 1, source: { kind: 'table', tableId: table.id }, joins: [], filters: [], dimensions: [], measures: [{ key: 'n', label: 'N', fn: 'count' }] };
    for (const k of ['built', 'fresh']) {
      await adminSql(
        `insert into public.reports (workspace_id, key, name, definition, live_definition, live_hash, status, source_table_ids) values ($1, $2, $2, $3::jsonb, $3::jsonb, 'h', 'ready', $4::uuid[])`,
        [ws, k, JSON.stringify(def), `{${table.id}}`],
      );
    }
    tableName = (await adminSql<{ p: string }>(`select physical_name p from public.data_tables where id = $1`, [table.id]))[0]!.p;
    await adminSql(`update public.workspaces set status = 'suspended', status_reason = 'fixture', status_changed_at = now() where id = $1`, [ws]);
    root = await mkdtemp(path.join(os.tmpdir(), 'wb-activate-'));
    dir = `${root}/out`;
    const c = await adminClient();
    try {
      await exportWorkspace(c, { slug, outDir: dir });
    } finally {
      c.release();
    }
    sha = await fileSha256(path.join(dir, 'manifest.json'));
    await adminSql(`drop schema if exists ${dataSchemaOf(ws)} cascade`);
    await adminSql(`drop role if exists wb_ws_${ws.replaceAll('-', '')}`);
    await adminSql('delete from private.workspace_keys where workspace_id = $1', [ws]);
    await adminSql('delete from public.workspaces where id = $1', [ws]);
    await withOwner((o) => importWorkspace(o, { dir, slug: `${slug}-copy`, name: 'Imported', knownKeks: ['fixture-kek'], execute: true, log: () => undefined }));
    ws = JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8')).workspaceId as string;
    // the import makes no report view: this one is as the platform's build would leave it
    const schema = dataSchemaOf(ws);
    await adminSql(`create materialized view "${schema}"."r_built" as select count(*)::bigint as n from "${schema}"."${tableName}"`);
  });
  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
    await adminSql(`drop schema if exists ${dataSchemaOf(ws)} cascade`);
    await adminSql(`drop role if exists wb_ws_${ws.replaceAll('-', '')}`);
    await adminSql('delete from private.workspace_keys where workspace_id = $1', [ws]);
    await adminSql('delete from public.workspaces where id = $1', [ws]);
    await dropCreatedWorkspaces();
    await t?.close();
  });

  const opts = (over: Record<string, unknown> = {}) => ({ workspaceId: ws, dir, manifestSha256: sha, acceptOverdue: 0, log: () => undefined, ...over });

  it('a dry run verifies the committed data as the owner, queues nothing and does not resume', async () => {
    const d = deps();
    const before = await outbox();
    const r = await withOwner((o) => activateWorkspace(o, opts({ dryRun: true }), d));
    expect(r.status).toBe('suspended');
    expect(d.resumed).toBe(0);
    expect(await outbox()).toBe(before);
    expect(Number((await adminSql<{ n: string }>(`select count(*) as n from public.report_refreshes where workspace_id = $1 and trigger = 'build'`, [ws]))[0]!.n)).toBe(0);
  });
  it('refuses a manifest hash that is not the one of the directory, and a wrong --accept-overdue, before a write', async () => {
    const before = await outbox();
    const bad = await withOwner((o) => activateWorkspace(o, opts({ manifestSha256: 'f'.repeat(64) }), deps()).catch((e: { code: string }) => e));
    expect((bad as { code: string }).code).toBe('manifest_hash_differs');
    const over = await withOwner((o) => activateWorkspace(o, opts({ acceptOverdue: 9999 }), deps()).catch((e: { code: string }) => e));
    expect((over as { code: string }).code).toBe('overdue_differs');
    expect(await outbox()).toBe(before);
    expect(Number((await adminSql<{ n: string }>(`select count(*) as n from public.workspaces where id = $1 and status = 'suspended'`, [ws]))[0]!.n)).toBe(1);
  });
  it('refresh-views finds the report that has a view through the catalog, and queues one build, one outbox message, for the one that has none', async () => {
    const first = await withOwner((o) => refreshViews(o, ws));
    expect(first).toMatchObject({ reports: 2, alreadyBuilt: 1, queued: 1 });
    const builds = await adminSql<{ key: string }>(`select r.key from public.report_refreshes f join public.reports r on r.id = f.report_id where f.workspace_id = $1 and f.trigger = 'build'`, [ws]);
    expect(builds.map((b) => b.key)).toEqual(['fresh']);
    expect(await outbox()).toBe(1);
    // a build that is queued is not queued again
    expect(await withOwner((o) => refreshViews(o, ws))).toMatchObject({ alreadyBuilt: 1, queued: 0 });
    expect(await outbox()).toBe(1);
  });
  it('activates: resumes once, and a second activate on the now active workspace refuses with not_suspended', async () => {
    const d = deps();
    const r = await withOwner((o) => activateWorkspace(o, opts(), d));
    expect(r.status).toBe('active');
    expect(d.resumed).toBe(1);
    const again = deps();
    const e = await withOwner((o) => activateWorkspace(o, opts(), again).catch((x: { code: string }) => x));
    expect((e as { code: string }).code).toBe('not_suspended');
    expect(again.resumed).toBe(0);
  });
  it('refresh-views refuses an active workspace', async () => {
    const e = await withOwner((o) => refreshViews(o, ws).catch((x: { code: string }) => x));
    expect((e as { code: string }).code).toBe('not_suspended');
  });
});
