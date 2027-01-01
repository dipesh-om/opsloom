import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from 'pg';
import { CATALOG_SQL, UNSENT_CHECK_SQL } from '../../src/cli/workspace-move/catalog';
import { tableChecksum } from '../../src/cli/workspace-move/checksum';
import { MoveError } from '../../src/cli/workspace-move/errors';
import { exportWorkspace } from '../../src/cli/workspace-move/export';
import { fileSha256, verifyExport, type Manifest } from '../../src/cli/workspace-move/manifest';
import { runCli, URL_VARIABLE } from '../../src/cli/workspace-export.run';
import { INCLUDED, checksumSkip } from '../../src/cli/workspace-move/table-lists';
import { adminClient, adminSql, adminTx } from '../support/db';
import { createTestApp, type TestApp } from '../support/app';
import { colReq, dropCreatedWorkspaces, makeConnector, makeRowsBulk, makeTable, makeWorkflow, makeWorkspace, toTableMeta } from '../support/factories';
import { SEED } from '../support/tokens';

// (WXI-E1 to E4) The workspace export against a real database: the files, the manifest, the refusals and the people file.
describe('[tenancy] workspace export writes one consistent snapshot', () => {
  let t: TestApp;
  let ws: string;
  let slug: string;
  // the temporary directories this spec made (mkdtemp), the only things it removes
  const roots: string[] = [];
  const tmp = async (): Promise<string> => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'wb-export-'));
    roots.push(dir);
    return dir;
  };
  // fixture people: personal values that may appear in people.json and nowhere else
  const PIA = { id: randomUUID(), email: 'pia.fixture@example.test', phone: '+15550100001' };
  const QUIN = { id: randomUUID(), phone: '+15550100002', standIn: 'p15550100002@phone.invalid' };
  // referenced only from the data table of the workspace (not members): a creator and a member cell
  const ZED = { id: randomUUID(), email: 'zed.fixture@example.test', phone: '+15550100003' };
  const MOE = { id: randomUUID(), email: 'moe.fixture@example.test', phone: '+15550100004' };
  // referenced only by a platform user column (audit_log.actor_id): no member, no data row
  const ABE = { id: randomUUID(), email: 'abe.fixture@example.test', phone: '+15550100005' };
  const GONE = randomUUID(); // referenced by a row, no user row: a deleted user
  const TOKEN = 'sk_live_fixture_0123_456789';
  // every secret value the fixture seeds (the second workspace's too): none may be in any file
  const OP_SECRET = 'op_secret_value_777';
  const INVOKER_SECRET = 'invoker_secret_value_888';
  const OTHER_SECRET = 'other_ws_secret_999';
  const OTHER_KEK = 'other-kek';
  let attachPath: string;
  let ws2: string;
  let slug2: string;
  let dataTable: { schema: string; physical: string; assignee: string };

  const runExport = async (over: { allowActiveRuns?: boolean; outDir?: string; batchSize?: number } = {}, deps?: Parameters<typeof exportWorkspace>[2]) => {
    const outDir = over.outDir ?? `${await tmp()}/out`;
    const client = await adminClient();
    try {
      const lines: string[] = [];
      const manifest = await exportWorkspace(client, { slug, outDir, allowActiveRuns: over.allowActiveRuns, batchSize: over.batchSize, log: (l) => lines.push(l) }, deps);
      return { manifest, outDir, lines };
    } finally {
      client.release();
    }
  };
  const filesOf = async (dir: string, sub = ''): Promise<string[]> => {
    const out: string[] = [];
    for (const e of await readdir(path.join(dir, sub), { withFileTypes: true })) out.push(...(e.isDirectory() ? await filesOf(dir, `${sub}${e.name}/`) : [`${sub}${e.name}`]));
    return out.sort();
  };
  const runExportOf = async (of: string) => {
    const outDir = `${await tmp()}/out`;
    const client = await adminClient();
    try {
      return { manifest: await exportWorkspace(client, { slug: of, outDir, allowActive: true }), outDir };
    } finally {
      client.release();
    }
  };
  const refusal = async (p: Promise<unknown>): Promise<string> => {
    try {
      await p;
    } catch (e) {
      if (e instanceof MoveError) return e.code;
      throw e;
    }
    return 'none';
  };
  const counts = async (): Promise<Record<string, number>> => {
    const out: Record<string, number> = {};
    for (const table of Object.keys(INCLUDED)) {
      const col = table === 'public.workspaces' ? 'id' : 'workspace_id';
      out[table] = Number((await adminSql<{ n: string }>(`select count(*) n from ${table} where ${col} = $1`, [ws]))[0]!.n);
    }
    return out;
  };

  /** A balanced two-line entry (and so a balance and a counter row) in the workspace's own ledger. */
  const seedLedger = async (w: string): Promise<void> => {
    await adminSql(`insert into public.ledger_buckets (workspace_id, key, label, currency, allow_negative) values ($1, 'payable', 'Payable', 'INR', true)`, [w]);
    await adminSql(`insert into public.ledger_accounts (workspace_id, key, label) values ($1, 'cust_1', 'Customer'), ($1, 'clearing', 'Clearing')`, [w]);
    await adminTx(async (q) => {
      const [{ id }] = await q<{ id: string }>(`insert into public.ledger_entries (workspace_id, kind, idempotency_key, request_hash, effective_at, source) values ($1, 'posting', 'fixture-1', 'h', now(), '{}') returning id`, [w]);
      for (const [account, amount] of [['cust_1', 5], ['clearing', -5]] as const) {
        await q(
          `insert into public.ledger_lines (workspace_id, entry_id, account_id, bucket_id, amount_minor, currency)
           select $1, $2, (select id from public.ledger_accounts where workspace_id = $1 and key = $3), (select id from public.ledger_buckets where workspace_id = $1 and key = 'payable'), $4, 'INR'`,
          [w, id, account, amount],
        );
      }
      await q('set constraints all immediate');
    });
  };
  /** An attachment row, with the path shape the table requires; returns its path. */
  const seedAttachment = async (w: string, tableId: string): Promise<string> => {
    const row = randomUUID();
    const p = `${w}/${tableId}/${row}/f.png`;
    await adminSql(`insert into public.row_attachments (workspace_id, table_id, row_id, path, name, size) values ($1, $2, $3, $4, 'f.png', 1234)`, [w, tableId, row, p]);
    return p;
  };

  beforeAll(async () => {
    t = await createTestApp();
    await adminSql(`delete from identity.users where email = any($1::text[])`, [[PIA.email, QUIN.standIn, ZED.email, MOE.email, ABE.email]]); // left by a run that did not end
    for (const [id, email, phone] of [[PIA.id, PIA.email, PIA.phone], [QUIN.id, QUIN.standIn, QUIN.phone], [ZED.id, ZED.email, ZED.phone], [MOE.id, MOE.email, MOE.phone], [ABE.id, ABE.email, ABE.phone]] as const) {
      await adminSql(`insert into identity.users (id, email, email_verified, name, phone_number, phone_number_verified) values ($1, $2, true, 'Fixture', $3, true)`, [id, email, phone]);
    }
    ws = (await makeWorkspace('alice', { bob: 'member' })).id;
    await adminSql(`insert into public.workspace_members (workspace_id, user_id, role) values ($1, $2, 'member'), ($1, $3, 'member')`, [ws, PIA.id, QUIN.id]);
    slug = (await adminSql<{ slug: string }>(`select slug from public.workspaces where id = $1`, [ws]))[0]!.slug;
    const table = await makeTable(ws, 'alice', 'accounts', [colReq('text', { key: 'code' }), colReq('member', { key: 'assignee' })]);
    const meta = await toTableMeta(table);
    await makeRowsBulk(meta, 25);
    // one data row made and assigned by people who are not members of the workspace
    const [assignee] = await adminSql<{ physical_name: string }>(`select physical_name from public.data_columns where table_id = $1 and key = 'assignee'`, [table.id]);
    dataTable = { schema: meta.schema, physical: meta.physicalName, assignee: assignee!.physical_name };
    await adminSql(`update "${dataTable.schema}"."${dataTable.physical}" set created_by = $1, updated_by = $1, "${dataTable.assignee}" = $2 where row_no = 1`, [ZED.id, MOE.id]);
    attachPath = await seedAttachment(ws, table.id);
    await seedLedger(ws);
    const wf = await makeWorkflow(ws, 'alice', {
      key: 'quiet',
      states: [{ key: 'start', name: 'Start', kind: 'initial' }, { key: 'done', name: 'Done', kind: 'final' }],
      transitions: [{ key: 'finish', name: 'Finish', fromStateKey: 'start', toStateKey: 'done' }],
    });
    await adminSql(`insert into public.invokers (workspace_id, workflow_id, kind, mode, config) values ($1, $2, 'webhook', 'start', $3::jsonb)`, [ws, wf.workflowId, JSON.stringify({ path: '/hook', secret: INVOKER_SECRET })]);
    await makeConnector(ws, {
      key: 'billing',
      baseUrl: 'https://api.example.test/v1?api_key=abc123&page=2',
      authType: 'bearer',
      authConfig: { token: TOKEN, scheme: 'bearer' },
      defaultHeaders: { Authorization: `Bearer ${TOKEN}0000`, Accept: 'application/json' },
    });
    const [conn] = await adminSql<{ id: string }>(`select id from public.connectors where workspace_id = $1 limit 1`, [ws]);
    await adminSql(`insert into public.connector_operations (workspace_id, connector_id, key, name, headers, query, body) values ($1, $2, 'charge', 'Charge', $3::jsonb, $4::jsonb, $5::jsonb)`, [
      ws,
      conn!.id,
      JSON.stringify({ 'X-Api-Key': OP_SECRET, Accept: 'application/json' }),
      JSON.stringify({ access_token: OP_SECRET, page: '1' }),
      JSON.stringify({ client_secret: OP_SECRET, amount: 5 }),
    ]);
    // a second workspace with rows of its own in every table the export reads by workspace: none of them may reach the first export
    ws2 = (await makeWorkspace('bob')).id;
    slug2 = (await adminSql<{ slug: string }>(`select slug from public.workspaces where id = $1`, [ws2]))[0]!.slug;
    const table2 = await makeTable(ws2, 'bob', 'accounts', [colReq('text', { key: 'code' })]);
    await makeRowsBulk(await toTableMeta(table2), 3);
    await makeConnector(ws2, { key: 'billing', baseUrl: `https://api.example.test/v1?api_key=${OTHER_SECRET}`, authType: 'bearer', authConfig: { token: OTHER_SECRET }, defaultHeaders: { Authorization: `Bearer ${OTHER_SECRET}` } });
    await adminSql(`insert into private.workspace_keys (workspace_id, version, wrapped_dek, kek_name) values ($1, 1, '\\x0a0b0c0d0e', $2) on conflict do nothing`, [ws2, OTHER_KEK]);
    await seedAttachment(ws2, table2.id);
    await seedLedger(ws2);
    // the workspace's wrapped data key (the key store makes one lazily, so the fixture adds a row of its own)
    await adminSql(`insert into private.workspace_keys (workspace_id, version, wrapped_dek, kek_name) values ($1, 1, '\\x0102030405', 'fixture-kek') on conflict do nothing`, [ws]);
    // a row that refers to a user who no longer exists
    await adminSql(`insert into public.audit_log (workspace_id, actor_id, action, target_type) values ($1, $2, 'fixture.deleted_user', 'workspace'), ($1, $3, 'fixture.actor_only', 'workspace')`, [ws, GONE, ABE.id]);
    // the export wants a suspended workspace: this one is (the second workspace stays active)
    await adminSql(`update public.workspaces set status = 'suspended', status_reason = 'fixture', status_changed_at = now() where id = $1`, [ws]);
  });
  afterAll(async () => {
    for (const dir of roots) await rm(dir, { recursive: true, force: true });
    await dropCreatedWorkspaces();
    await adminSql(`delete from identity.users where id = any($1::uuid[])`, [[PIA.id, QUIN.id, ZED.id, MOE.id, ABE.id]]);
    await t?.close();
  });

  describe('files (WXI-E1)', () => {
    it('writes the layout and leaves the source unchanged', async () => {
      const before = { counts: await counts(), catalog: await adminSql(CATALOG_SQL) };
      const { outDir } = await runExport();
      const top = (await readdir(outDir)).sort();
      expect(top).toEqual(['data', 'files.json', 'keys.json', 'manifest.json', 'people.json', 'tables', 'workspace.json']);
      const tables = (await readdir(path.join(outDir, 'tables'))).sort();
      expect(tables).toEqual(Object.keys(INCLUDED).filter((x) => x !== 'public.workspaces').map((x) => `${x}.ndjson`).sort());
      expect((await readdir(path.join(outDir, 'data'))).length).toBe(1);
      expect(await counts()).toEqual(before.counts);
      expect(await adminSql(CATALOG_SQL)).toEqual(before.catalog);
      // owner only: the directories and the files
      for (const d of [outDir, path.join(outDir, 'tables'), path.join(outDir, 'data')]) expect({ d: path.basename(d), mode: (await stat(d)).mode & 0o777 }).toEqual({ d: path.basename(d), mode: 0o700 });
      expect((await stat(path.join(outDir, 'people.json'))).mode & 0o777).toBe(0o600);
    });

    it('reads in one read-only repeatable-read transaction, in UTC, and ends it', async () => {
      const seen: string[] = [];
      const client = await adminClient();
      const proxy = { query: (text: string, values?: unknown[]) => (seen.push(text.split('\n')[0]!.slice(0, 60)), client.query(text, values)) };
      const outDir = `${await tmp()}/out`;
      try {
        await exportWorkspace(proxy as never, { slug, outDir });
      } finally {
        client.release();
      }
      expect(seen[0]).toBe('begin isolation level repeatable read read only');
      expect(seen[1]).toBe("set local time zone 'UTC'");
      expect(seen[2]).toBe('set local row_security = off'); // row level security never thins the export quietly
      expect(seen[seen.length - 1]).toBe('rollback');
    });

    it('writes the workspace row without the host fields and the people file alone holds personal values', async () => {
      const { outDir } = await runExport();
      const w = JSON.parse(await readFile(path.join(outDir, 'workspace.json'), 'utf8')) as Record<string, unknown>;
      expect(Object.keys(w).sort()).toEqual(['created_at', 'default_role_keys', 'id', 'max_invoke_depth', 'owner_id', 'settings']);
      expect(w.id).toBe(ws);
    });

    it('refuses a directory that is not empty', async () => {
      const dir = await tmp();
      await writeFile(path.join(dir, 'keep.txt'), 'x');
      expect(await refusal(runExport({ outDir: dir }))).toBe('export_dir_not_empty');
    });
  });

  describe('manifest (WXI-E2)', () => {
    let manifest: Manifest;
    let outDir: string;
    beforeAll(async () => {
      ({ manifest, outDir } = await runExport());
    });

    it('holds each included table with its row count and checksum, and they match the files', async () => {
      expect(Object.keys(manifest.tables).sort()).toEqual(Object.keys(INCLUDED).sort());
      for (const [table, e] of Object.entries(manifest.tables)) {
        const rows = (await readFile(path.join(outDir, e.file), 'utf8')).split('\n').filter((l) => l !== '');
        expect({ table, ...tableChecksum(rows, checksumSkip(table)) }).toEqual({ table, count: e.rows, sha256: e.sha256 });
      }
      expect(manifest.tables['public.workspace_members']!.rows).toBe(4); // alice, bob, pia, quin
      expect(await verifyExport(outDir)).toEqual([]);
    });

    it('holds the data tables, the derived tables, the attachments, the keys and the schema fingerprint', () => {
      expect(manifest.data.tables).toHaveLength(1);
      expect(manifest.data.tables[0]!.rows).toBe(25);
      expect(Object.values(manifest.derived).map((d) => d.rows)).toEqual([2, 1]); // this workspace's balances and counter only
      expect(Object.keys(manifest.derived).sort()).toEqual(['public.ledger_balances', 'public.ledger_counters']);
      expect(manifest.attachments).toEqual({ count: 1, bytes: 1234 });
      expect(manifest.keks).toEqual(['fixture-kek']);
      expect(manifest.workspaceStatus).toBe('suspended');
      expect(manifest.schemaFingerprint).toMatch(/^[0-9a-f]{64}$/);
      expect(manifest.formatVersion).toBe(1);
      expect(manifest.workspaceId).toBe(ws);
    });

    it('fails when a table file, the keys or the people are changed, or a file is added or removed', async () => {
      const copy = async (): Promise<string> => {
        const dir = `${await tmp()}/copy`;
        await cp(outDir, dir, { recursive: true });
        return dir;
      };
      let dir = await copy();
      const file = path.join(dir, manifest.tables['public.workspace_members']!.file);
      await writeFile(file, (await readFile(file, 'utf8')).replace('member', 'owner'));
      expect(await verifyExport(dir)).toEqual(['file tables/public.workspace_members.ndjson has changed']);
      dir = await copy();
      await writeFile(path.join(dir, 'keys.json'), '[]\n');
      expect(await verifyExport(dir)).toEqual(['file keys.json has changed']);
      dir = await copy();
      await writeFile(path.join(dir, 'extra.json'), '{}');
      await rm(path.join(dir, 'people.json'));
      expect((await verifyExport(dir)).sort()).toEqual(['file extra.json is not in the manifest', 'file people.json is missing']);
    });
  });

  describe('refusals (WXI-E3)', () => {
    it('refuses while workflow runs are running, unless it is allowed', async () => {
      const [wf] = await adminSql<{ id: string }>(`select id from public.workflows where workspace_id = $1 limit 1`, [ws]);
      if (!wf) {
        // no workflow in the fixture: make a minimal one through the table-less path is not possible, so the run row needs a workflow
        const { makeWorkflow } = await import('../support/factories');
        await makeWorkflow(ws, 'alice', {
          key: 'quiet',
          states: [{ key: 'start', name: 'Start', kind: 'initial' }, { key: 'done', name: 'Done', kind: 'final' }],
          transitions: [{ key: 'finish', name: 'Finish', fromStateKey: 'start', toStateKey: 'done' }],
        });
      }
      const [{ workflow_id, version_id }] = await adminSql<{ workflow_id: string; version_id: string }>(
        `select workflow_id, id as version_id from public.workflow_versions where workspace_id = $1 and status = 'published' limit 1`,
        [ws],
      );
      const [{ id: run }] = await adminSql<{ id: string }>(
        `insert into public.workflow_runs (workspace_id, workflow_id, version_id, status, started_by, run_no) values ($1, $2, $3, 'running', $4, 9001) returning id`,
        [ws, workflow_id, version_id, SEED.users.alice],
      );
      try {
        expect(await refusal(runExport())).toBe('active_runs');
        const { manifest } = await runExport({ allowActiveRuns: true });
        expect(manifest.activeRuns).toBe(1);
      } finally {
        await adminSql(`delete from public.workflow_runs where id = $1`, [run]);
      }
    });

    it('refuses when a scrubbed column still holds a secret after the scrub, and leaves no file', async () => {
      const outDir = `${await tmp()}/out`;
      expect(await refusal(runExport({ outDir }, { scrubColumn: (_t, _c, v) => v }))).toBe('secret_left');
      expect(await readdir(outDir).catch(() => [])).toEqual([]);
    });

    it('refuses when the workspace owner is not among the people', async () => {
      expect(await refusal(runExport({}, { loadPeople: async () => [] }))).toBe('owner_not_in_people');
    });

    it('refuses a slug that names no workspace', async () => {
      const client = await adminClient();
      try {
        const outDir = `${await tmp()}/out`;
        expect(await refusal(exportWorkspace(client, { slug: 'no-such-workspace', outDir }))).toBe('workspace_not_found');
      } finally {
        client.release();
      }
    });
  });

  describe('people (WXI-E4)', () => {
    let outDir: string;
    beforeAll(async () => {
      ({ outDir } = await runExport());
    });

    it('lists each member and each referenced user: phone and email as they are, a stand-in address as phone only, a deleted user not at all', async () => {
      const people = JSON.parse(await readFile(path.join(outDir, 'people.json'), 'utf8')) as { id: string; phone: string | null; email: string | null }[];
      const by = new Map(people.map((p) => [p.id, p]));
      expect(by.get(PIA.id)).toEqual({ id: PIA.id, phone: PIA.phone, email: PIA.email });
      expect(by.get(QUIN.id)).toEqual({ id: QUIN.id, phone: QUIN.phone, email: null });
      expect(by.get(SEED.users.alice)).toMatchObject({ id: SEED.users.alice, email: 'alice@example.com' });
      expect(by.has(SEED.users.bob)).toBe(true);
      expect(by.has(GONE)).toBe(false);
      // users who appear only in the data table: its creator and a member cell (neither is a member of the workspace)
      expect(by.get(ZED.id)).toEqual({ id: ZED.id, phone: ZED.phone, email: ZED.email });
      expect(by.get(ABE.id)).toEqual({ id: ABE.id, phone: ABE.phone, email: ABE.email }); // a platform user column, no data row
      expect(by.get(MOE.id)).toEqual({ id: MOE.id, phone: MOE.phone, email: MOE.email });
    });

    it('is the only file that holds a personal value', async () => {
      const files = [...(await readdir(path.join(outDir, 'tables'))).map((f) => `tables/${f}`), ...(await readdir(path.join(outDir, 'data'))).map((f) => `data/${f}`), 'workspace.json', 'keys.json', 'files.json', 'manifest.json'];
      for (const f of files) {
        const text = await readFile(path.join(outDir, f), 'utf8');
        for (const v of [PIA.email, PIA.phone, QUIN.phone, QUIN.standIn, ZED.email, ZED.phone, MOE.email, MOE.phone, ABE.email, ABE.phone, 'alice@example.com', 'bob@example.com']) expect({ f, has: text.includes(v) }).toEqual({ f, has: false });
      }
    });
  });

  describe('secrets (WXI-L6 follow-ups carried here)', () => {
    it('leaves no credential in any file, keeps the rest of a connector, and reports what the scrub took out as counts', async () => {
      const { outDir, manifest } = await runExport();
      const text = await readFile(path.join(outDir, 'tables/public.connectors.ndjson'), 'utf8');
      const row = JSON.parse(text.split('\n')[0]!) as Record<string, unknown>;
      expect(row.base_url).toBe('https://api.example.test/v1?page=2');
      expect(row.auth_config).toEqual({ scheme: 'bearer' });
      expect(row.default_headers).toEqual({ Accept: 'application/json' });
      // every file of the export, for every secret value the fixture seeded (this workspace's and the other one's)
      for (const f of await filesOf(outDir)) {
        const body = await readFile(path.join(outDir, f), 'utf8');
        for (const v of [TOKEN, 'abc123', OP_SECRET, INVOKER_SECRET, OTHER_SECRET, OTHER_KEK, 'Bearer ']) expect({ f, v, has: body.includes(v) }).toEqual({ f, v, has: false });
      }
      const by = Object.fromEntries(manifest.scrubbed.map((s) => [`${s.table}.${s.column}`, s]));
      expect(by['public.connectors.base_url']).toEqual({ table: 'public.connectors', column: 'base_url', removed: 1, nulled: 0 });
      expect(by['public.connectors.auth_config']).toMatchObject({ removed: 1 });
      expect(by['public.connectors.default_headers']).toMatchObject({ removed: 1 });
      for (const k of ['public.connector_operations.headers', 'public.connector_operations.query', 'public.connector_operations.body', 'public.invokers.config']) expect({ k, removed: by[k]?.removed }).toEqual({ k, removed: 1 });
      expect(JSON.stringify(manifest)).not.toMatch(/sk_live|abc123/);
    });
  });

  describe('unsent deliveries (WXI-L6 follow-up carried here)', () => {
    it('skips a delivery that is still to be sent (its message holds the address and text) and counts it', async () => {
      await adminSql(
        `insert into public.notification_deliveries (workspace_id, channel, recipient_masked, status, message, finished_at) values ($1, 'email', 'a***@example.test', 'queued', '{"to":"queued.person@example.test","text":"hello"}'::jsonb, null),
                                                                                                                    ($1, 'email', 'b***@example.test', 'sent', null, now())`,
        [ws],
      );
      const { outDir, manifest } = await runExport();
      const e = manifest.tables['public.notification_deliveries']!;
      expect({ rows: e.rows, skipped: e.skipped }).toEqual({ rows: 1, skipped: 1 });
      expect(await readFile(path.join(outDir, e.file), 'utf8')).not.toMatch(/queued\.person|"message"/);
    });
  });
  describe('one workspace only (a second workspace holds rows in every table)', () => {
    it('writes nothing of the other workspace: no row, no key, no file, no ledger row', async () => {
      const { outDir, manifest } = await runExport();
      for (const f of await filesOf(outDir)) {
        const body = await readFile(path.join(outDir, f), 'utf8');
        expect({ f, other: body.includes(ws2) }).toEqual({ f, other: false });
        if (f.startsWith('tables/')) {
          for (const line of body.split('\n').filter((l) => l !== '')) expect({ f, ws: (JSON.parse(line) as { workspace_id?: string }).workspace_id }).toEqual({ f, ws });
        }
      }
      const keys = JSON.parse(await readFile(path.join(outDir, 'keys.json'), 'utf8')) as { workspace_id: string }[];
      expect(keys.map((k) => k.workspace_id)).toEqual([ws]);
      const files = JSON.parse(await readFile(path.join(outDir, 'files.json'), 'utf8')) as { path: string }[];
      expect(files.map((f) => f.path)).toEqual([attachPath]);
      expect(manifest.keks).toEqual(['fixture-kek']);
      expect(manifest.attachments).toEqual({ count: 1, bytes: 1234 });
      // the derived rows are this workspace's own (two balances and one counter), and the same as the database holds for it
      const [own] = await adminSql<{ b: string; c: string }>(`select (select count(*) from public.ledger_balances where workspace_id = $1) b, (select count(*) from public.ledger_counters where workspace_id = $1) c`, [ws]);
      expect({ b: manifest.derived['public.ledger_balances']!.rows, c: manifest.derived['public.ledger_counters']!.rows }).toEqual({ b: Number(own!.b), c: Number(own!.c) });
      const other = await runExportOf(slug2);
      expect(other.manifest.workspaceId).toBe(ws2);
      expect(other.manifest.data.tables[0]!.rows).toBe(3);
    });
  });

  describe('every row, whatever the page size', () => {
    it('writes all rows of a table longer than a page, in the same bytes as a large page', async () => {
      const small = await runExport({ batchSize: 7 });
      const large = await runExport();
      expect(small.manifest.data.tables[0]!.rows).toBe(25);
      const have = await counts();
      for (const [table, e] of Object.entries(small.manifest.tables)) expect({ table, rows: e.rows + (e.skipped ?? 0) }).toEqual({ table, rows: have[table] });
      for (const f of await filesOf(small.outDir)) {
        if (f === 'manifest.json') continue;
        expect({ f, same: (await readFile(path.join(small.outDir, f), 'utf8')) === (await readFile(path.join(large.outDir, f), 'utf8')) }).toEqual({ f, same: true });
      }
    });
  });

  describe('refusals at export level (WXI-E3)', () => {
    const through = async (fake: (text: string, values?: unknown[]) => { rows: Record<string, unknown>[] } | null): Promise<string> => {
      const client = await adminClient();
      const outDir = `${await tmp()}/out`;
      try {
        const proxy = { query: async (text: string, values?: unknown[]) => fake(text, values) ?? client.query(text, values) };
        return await refusal(exportWorkspace(proxy as never, { slug, outDir }));
      } finally {
        client.release();
      }
    };
    it('refuses when the source has a column the lists do not place (lists_out_of_date)', async () => {
      const real = (await adminSql(CATALOG_SQL)) as Record<string, unknown>[];
      expect(await through((text) => (text === CATALOG_SQL ? { rows: [...real, { table: 'public.workspace_members', column: 'login_password', generated: false, type: 'text', fk: null }] } : null))).toBe('lists_out_of_date');
    });
    it('refuses when the unsent-delivery check names other statuses than the list (lists_out_of_date)', async () => {
      const [{ def }] = await adminSql<{ def: string }>(UNSENT_CHECK_SQL);
      expect(await through((text) => (text === UNSENT_CHECK_SQL ? { rows: [{ def: def.replace("'retrying'::text", "'parked'::text") }] } : null))).toBe('lists_out_of_date');
    });
    it('refuses when the unsent-delivery check cannot be read (constraint_unreadable)', async () => {
      expect(await through((text) => (text === UNSENT_CHECK_SQL ? { rows: [{ def: 'CHECK (true)' }] } : null))).toBe('constraint_unreadable');
    });
    it('refuses when the data schema holds a table public.data_tables does not list (data_tables_differ)', async () => {
      await adminSql(`create table "${dataTable.schema}"."stray_fixture" (id int)`);
      try {
        expect(await refusal(runExport())).toBe('data_tables_differ');
      } finally {
        await adminSql(`drop table "${dataTable.schema}"."stray_fixture"`);
      }
    });
    it('leaves nothing in the directory after any refusal', async () => {
      const outDir = `${await tmp()}/out`;
      expect(await refusal(runExport({ outDir }, { loadPeople: async () => [] }))).toBe('owner_not_in_people');
      expect(await readdir(outDir).catch(() => [])).toEqual([]);
    });
  });

  describe('the command (exit codes)', () => {
    const env = (): Record<string, string> => ({ [URL_VARIABLE]: process.env.DATABASE_URL_DIRECT! });
    const database = (): string => new URL(process.env.DATABASE_URL_DIRECT!).pathname.slice(1);
    it('exits 0 with the counts, and non-zero with the refusal code for each refusal, leaving no file', async () => {
      const ok = `${await tmp()}/ok`;
      const done = await runCli(['--source', database(), '--workspace', slug, '--out', ok], env());
      expect(done.code).toBe(0);
      expect(done.out.join('\n')).toMatch(/^exported workspace /m);
      expect(await verifyExport(ok)).toEqual([]);

      const taken = await tmp();
      await writeFile(path.join(taken, 'keep.txt'), 'x');
      const cases: [string[], string][] = [
        [['--source', database(), '--workspace', slug, '--out', taken], 'export_dir_not_empty'],
        [['--source', database(), '--workspace', 'no-such-workspace', '--out', `${await tmp()}/o`], 'workspace_not_found'],
        [['--source', database(), '--workspace', slug2, '--out', `${await tmp()}/o`], 'workspace_not_suspended'],
      ];
      for (const [argv, code] of cases) {
        const r = await runCli(argv, env());
        expect({ code: r.code, err: r.err.join('\n') }).toEqual({ code: 1, err: expect.stringContaining(`refused (${code})`) });
      }
      expect(await readdir(taken)).toEqual(['keep.txt']);
      const flagged = `${await tmp()}/flag`;
      expect((await runCli(['--source', database(), '--workspace', slug2, '--out', flagged, '--allow-active'], env())).code).toBe(0);
    });
  });

  describe('the owner login', () => {
    // the local stack's owner login (db/bootstrap.sql): the role the plan names as the export login
    const ownerUrl = (): string => {
      const u = new URL(process.env.DATABASE_URL_DIRECT!);
      u.username = 'wb_owner';
      u.password = 'wb_owner_local';
      return u.toString();
    };
    it('exports as wb_owner (it reads the data schema by SET ROLE wb_ddl) the same rows as the superuser', async () => {
      const client = new Client({ connectionString: ownerUrl() });
      await client.connect();
      const outDir = `${await tmp()}/owner`;
      try {
        expect((await client.query('select current_user as u, (select rolsuper from pg_roles where rolname = current_user) as su')).rows[0]).toEqual({ u: 'wb_owner', su: false });
        const m = await exportWorkspace(client, { slug, outDir });
        const ref = await runExport();
        expect(m.data.tables.map((d) => d.rows)).toEqual([25]);
        expect(m.data.tables[0]!.sha256).toBe(ref.manifest.data.tables[0]!.sha256);
        expect(m.tables).toEqual(ref.manifest.tables);
        expect(await verifyExport(outDir)).toEqual([]);
        // the role is back to the login's own after the data tables
        expect((await client.query('select current_user as u')).rows[0]).toEqual({ u: 'wb_owner' });
      } finally {
        await client.end();
      }
    });
    it('says so when the login cannot SET ROLE wb_ddl, and leaves no file', async () => {
      const client = await adminClient();
      const outDir = `${await tmp()}/denied`;
      try {
        const proxy = { query: async (text: string, values?: unknown[]) => (text.startsWith('set local role') ? client.query('select 1/0') : client.query(text, values)) };
        expect(await refusal(exportWorkspace(proxy as never, { slug, outDir }))).toBe('data_role_unavailable');
        expect(await readdir(outDir).catch(() => [])).toEqual([]);
      } finally {
        client.release();
      }
    });
  });

  describe('the manifest is checked against the files (WXI-E2)', () => {
    let outDir: string;
    const copy = async (): Promise<string> => {
      const dir = `${await tmp()}/copy`;
      await cp(outDir, dir, { recursive: true });
      return dir;
    };
    /** Rewrites a table file and puts its new bytes' sha256 in the manifest, as a careful editor would: only the row check can then tell. */
    const edit = async (dir: string, rel: string, fn: (lines: string[]) => string[]): Promise<void> => {
      const file = path.join(dir, rel);
      await writeFile(file, `${fn((await readFile(file, 'utf8')).split('\n').filter((l) => l !== '')).join('\n')}\n`);
      const mf = path.join(dir, 'manifest.json');
      const m = JSON.parse(await readFile(mf, 'utf8')) as Manifest;
      m.files[rel] = await fileSha256(file);
      await writeFile(mf, JSON.stringify(m));
    };
    beforeAll(async () => {
      ({ outDir } = await runExport());
    });
    it('catches rows in another order and a missing row, even when the file hash was fixed up', async () => {
      const rel = 'tables/public.workspace_members.ndjson';
      let dir = await copy();
      await edit(dir, rel, (l) => [...l].reverse());
      expect(await verifyExport(dir)).toEqual(['table public.workspace_members: the rows do not match the manifest checksum']);
      dir = await copy();
      await edit(dir, rel, (l) => l.slice(1));
      expect(await verifyExport(dir)).toEqual(['table public.workspace_members: 3 rows, the manifest says 4']);
      dir = await copy();
      await edit(dir, `data/${(await readdir(path.join(outDir, 'data')))[0]!}`, (l) => l.slice(0, -1));
      expect((await verifyExport(dir))[0]).toMatch(/^table data .*: 24 rows, the manifest says 25$/);
    });
    it('catches a manifest that leaves out an included table or a file, or names a path outside the directory', async () => {
      let dir = await copy();
      let m = JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8')) as Manifest;
      delete m.tables['public.workspace_members'];
      await writeFile(path.join(dir, 'manifest.json'), JSON.stringify(m));
      expect(await verifyExport(dir)).toContain('table public.workspace_members is not in the manifest');
      dir = await copy();
      m = JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8')) as Manifest;
      delete m.files['keys.json'];
      await writeFile(path.join(dir, 'manifest.json'), JSON.stringify(m));
      expect(await verifyExport(dir)).toEqual(expect.arrayContaining(['file keys.json is not covered by the manifest']));
      dir = await copy();
      m = JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8')) as Manifest;
      m.files['../outside.json'] = 'x';
      await writeFile(path.join(dir, 'manifest.json'), JSON.stringify(m));
      expect(await verifyExport(dir)).toEqual(['a path in the manifest leaves the export directory']);
    });
  });

  describe('the owner and the status', () => {
    it('exports a workspace whose owner is not one of its members, and lists the owner among the people', async () => {
      const [{ owner_id }] = await adminSql<{ owner_id: string }>(`select owner_id from public.workspaces where id = $1`, [ws2]);
      await adminTx(async (q) => {
        await q(`set local session_replication_role = replica`);
        await q(`delete from public.workspace_members where workspace_id = $1 and user_id = $2`, [ws2, owner_id]);
      });
      const client = await adminClient();
      try {
        const outDir = `${await tmp()}/o`;
        await exportWorkspace(client, { slug: slug2, outDir, allowActive: true });
        const people = JSON.parse(await readFile(path.join(outDir, 'people.json'), 'utf8')) as { id: string }[];
        expect(people.map((p) => p.id)).toContain(owner_id);
      } finally {
        client.release();
      }
    });
    it('refuses a workspace that is not suspended, and exports it with --allow-active, recording the status and warning', async () => {
      const client = await adminClient();
      try {
        const refused = `${await tmp()}/o`;
        expect(await refusal(exportWorkspace(client, { slug: slug2, outDir: refused }))).toBe('workspace_not_suspended');
        expect(await readdir(refused).catch(() => [])).toEqual([]);
        const lines: string[] = [];
        const m = await exportWorkspace(client, { slug: slug2, outDir: `${await tmp()}/o`, allowActive: true, log: (l) => lines.push(l) });
        expect(m.workspaceStatus).toBe('active');
        expect(lines.some((l) => l.startsWith('warning: the workspace is active'))).toBe(true);
      } finally {
        client.release();
      }
    });
  });
  describe('a change to a data table while the export runs (an active workspace, --allow-active)', () => {
    let slug3: string;
    let table3: string;
    let meta3: Awaited<ReturnType<typeof toTableMeta>>;
    beforeAll(async () => {
      const ws3 = (await makeWorkspace('bob')).id;
      slug3 = (await adminSql<{ slug: string }>(`select slug from public.workspaces where id = $1`, [ws3]))[0]!.slug;
      meta3 = await toTableMeta(await makeTable(ws3, 'bob', 'scratch', [colReq('text', { key: 'code' })]));
      await makeRowsBulk(meta3, 9);
      table3 = `"${meta3.schema}"."${meta3.physicalName}"`;
    });
    /** Runs `ddl` on another connection after the export has read its tables and before it locks the first data table. */
    const exportWith = async (ddl: string): Promise<string> => {
      const client = await adminClient();
      const outDir = `${await tmp()}/o`;
      let done = false;
      const proxy = {
        query: async (text: string, values?: unknown[]) => {
          if (!done && text.startsWith('lock table')) {
            done = true;
            await adminSql(ddl);
          }
          return client.query(text, values);
        },
      };
      try {
        const code = await refusal(exportWorkspace(proxy as never, { slug: slug3, outDir, allowActive: true }));
        expect(await readdir(outDir).catch(() => [])).toEqual([]); // nothing is left behind
        return code;
      } finally {
        client.release();
      }
    };
    it('exports all rows when nothing changes', async () => {
      const client = await adminClient();
      try {
        const m = await exportWorkspace(client, { slug: slug3, outDir: `${await tmp()}/o`, allowActive: true });
        expect(m.data.tables[0]!.rows).toBe(9);
      } finally {
        client.release();
      }
    });
    it('refuses a truncate that landed after the snapshot, not an export of 0 rows that verifies', async () => {
      expect(await exportWith(`truncate ${table3}`)).toBe('data_changed');
      await makeRowsBulk(meta3, 9);
    });
    it('refuses a rewrite of the table after the snapshot', async () => {
      expect(await exportWith(`alter table ${table3} add column rewritten_fixture double precision default random()`)).toBe('data_changed');
      await adminSql(`alter table ${table3} drop column rewritten_fixture`);
    });
    it('refuses a column added after the snapshot', async () => {
      expect(await exportWith(`alter table ${table3} add column added_fixture int default 7`)).toBe('data_changed');
      await adminSql(`alter table ${table3} drop column added_fixture`);
    });
  });
});
