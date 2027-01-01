import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from 'pg';
import { MoveError } from '../../src/cli/workspace-move/errors';
import { exportWorkspace } from '../../src/cli/workspace-move/export';
import { TableHasher } from '../../src/cli/workspace-move/checksum';
import { checksumSkip } from '../../src/cli/workspace-move/table-lists';
import { CATALOG_SQL } from '../../src/cli/workspace-move/catalog';
import { fileSha256, type Manifest } from '../../src/cli/workspace-move/manifest';
import { verifyImport } from '../../src/cli/workspace-move/verify';
import { importWorkspace, type ImportOptions, type ImportResult } from '../../src/cli/workspace-move/import';
import { adminClient, adminSql, adminTx } from '../support/db';
import { createTestApp, type TestApp } from '../support/app';
import { colReq, dataSchemaOf, dropCreatedWorkspaces, makeConnector, makeRowsBulk, makeTable, makeWorkflow, makeWorkspace, toTableMeta } from '../support/factories';
import { as } from '../support/http';
import { rememberWorkspaceKey } from '../support/physical';

// (WXI-I1 to I8) The workspace import against a real database. Every describe builds the source workspace it needs (a fresh id, a fresh fixture),
// exports it, takes it off the database and imports it: no test depends on another having run.
describe('[tenancy] workspace import loads an export in one transaction', () => {
  let t: TestApp;
  const roots: string[] = [];
  const made: Src[] = [];
  let phoneSeq = 100 + Math.floor(Math.random() * 500);

  interface Person {
    id: string;
    email: string;
    phone: string;
  }
  interface Src {
    ws: string;
    slug: string;
    key: string;
    dir: string;
    pia: Person;
    accounts: string;
    /** structure of the data schema before it was taken off the database */
    catalog?: Awaited<ReturnType<typeof schemaCatalog>>;
    /** rows of the tables the tests compare by value, before the source was taken off the database */
    rows?: Record<string, unknown[]>;
    historyRows?: number;
  }

  /** Everything of a data schema that is structure (the per-workflow run sequences are made when a workflow first runs, so they are not part of it): columns, constraints, indexes, triggers, policies, sequences (not their values), grants, owners and the workspace role. */
  const schemaCatalog = async (id: string) => {
    const q = (sql: string) => adminSql(sql.replaceAll('$S', `'${dataSchemaOf(id)}'`).replaceAll('$R', `'wb_ws_${id.replaceAll('-', '')}'`));
    return {
      columns: await q(`select table_name, column_name, data_type, udt_name, column_default, is_nullable, is_generated, generation_expression from information_schema.columns where table_schema = $S order by 1, ordinal_position`),
      constraints: await q(`select c.relname, k.conname, pg_get_constraintdef(k.oid) as def, k.condeferrable from pg_constraint k join pg_class c on c.oid = k.conrelid where c.relnamespace = $S::regnamespace order by 1, 2`),
      indexes: await q(`select tablename, indexname, indexdef from pg_indexes where schemaname = $S order by 1, 2`),
      triggers: await q(`select c.relname, g.tgname, pg_get_triggerdef(g.oid) as def, g.tgenabled from pg_trigger g join pg_class c on c.oid = g.tgrelid where c.relnamespace = $S::regnamespace and not g.tgisinternal order by 1, 2`),
      policies: await q(`select tablename, policyname, cmd, roles, qual, with_check from pg_policies where schemaname = $S order by 1, 2`),
      sequences: await q(`select sequencename, data_type, start_value, min_value, max_value, increment_by, cycle, sequenceowner from pg_sequences where schemaname = $S and sequencename not like 's\\_wf\\_%' order by 1`),
      acls: await q(`select c.relname, c.relkind, c.relacl::text as acl, pg_get_userbyid(c.relowner) as owner from pg_class c where c.relnamespace = $S::regnamespace and c.relkind in ('r', 'S', 'v', 'm') and c.relname not like 's\\_wf\\_%' order by 1`),
      schema: await q(`select nspacl::text as acl, pg_get_userbyid(nspowner) as owner from pg_namespace where nspname = $S`),
      role: await q(`select rolname, rolcanlogin, rolinherit, array(select b.rolname from pg_auth_members m join pg_roles b on b.oid = m.roleid where m.member = r.oid order by 1) as member_of from pg_roles r where rolname = $R`),
    };
  };
  const ownerClient = async (): Promise<Client> => {
    const u = new URL(process.env.DATABASE_URL_DIRECT!);
    u.username = 'wb_owner';
    u.password = 'wb_owner_local';
    const c = new Client({ connectionString: u.toString() });
    await c.connect();
    return c;
  };
  const exportDirOf = async (dir: string): Promise<Manifest> => JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8')) as Manifest;
  const runImport = async (s: Src, over: Partial<ImportOptions> = {}): Promise<{ r: ImportResult; lines: string[] }> => {
    const c = await ownerClient();
    try {
      const lines: string[] = [];
      const r = await importWorkspace(c, { dir: s.dir, slug: `${s.slug}-copy`, name: 'Imported', knownKeks: ['fixture-kek'], log: (l) => lines.push(l), ...over });
      return { r, lines };
    } finally {
      await c.end();
    }
  };
  /** The source off the database (idempotent): its schema, role, keys and workspace row. */
  const detach = async (s: Src): Promise<void> => {
    await adminSql(`drop schema if exists ${dataSchemaOf(s.ws)} cascade`);
    await adminSql(`drop role if exists wb_ws_${s.ws.replaceAll('-', '')}`);
    await adminSql('delete from private.workspace_keys where workspace_id = $1', [s.ws]);
    await adminSql('delete from public.workspaces where id = $1', [s.ws]);
  };
  const forget = async (s: Src): Promise<void> => {
    await adminSql('delete from identity.users where id = $1 or email = $2 or phone_number = $3', [s.pia.id, s.pia.email, s.pia.phone]);
  };
  const exists = async (s: Src): Promise<boolean> => Number((await adminSql<{ n: string }>(`select count(*) as n from public.workspaces where id = $1`, [s.ws]))[0]!.n) > 0;
  const gone = async (s: Src): Promise<boolean> =>
    Number((await adminSql<{ n: string }>(`select (select count(*) from public.workspaces where id = $1) + (select count(*) from pg_namespace where nspname = $2) + (select count(*) from pg_roles where rolname = $3) as n`, [s.ws, `${dataSchemaOf(s.ws)}`, `wb_ws_${s.ws.replaceAll('-', '')}`]))[0]!.n) === 0;

  /** An entry whose id and `seq` are given; its two lines balance. */
  const postEntry = async (w: string, id: string, idem: string, amount: number, extra: { by?: string; hash?: string } = {}): Promise<void> => {
    await adminTx(async (q) => {
      await q(`insert into public.ledger_entries (id, workspace_id, kind, idempotency_key, request_hash, effective_at, source, posted_by, approved_by) values ($1, $2, 'posting', $3, $4, now(), '{}', $5, $5)`, [id, w, idem, extra.hash ?? 'h', extra.by ?? null]);
      for (const [account, a] of [['cust_1', amount], ['clearing', -amount]] as const) {
        await q(
          `insert into public.ledger_lines (workspace_id, entry_id, account_id, bucket_id, amount_minor, currency)
           select $1, $2, (select id from public.ledger_accounts where workspace_id = $1 and key = $3), (select id from public.ledger_buckets where workspace_id = $1 and key = 'payable'), $4, 'INR'`,
          [w, id, account, a],
        );
      }
      await q('set constraints all immediate');
    });
  };

  /** A source workspace: a table with members, a link, and a key row; `rich` adds every kind of rule the import has (see the test names). */
  const buildSource = async (rich: boolean): Promise<Src> => {
    phoneSeq++;
    const pia: Person = { id: randomUUID(), email: `pia.${randomUUID().slice(0, 8)}@example.test`, phone: `+15550100${String(phoneSeq).padStart(3, '0')}` };
    await adminSql(`insert into identity.users (id, email, email_verified, name, phone_number, phone_number_verified) values ($1, $2, true, 'Fixture', $3, true)`, [pia.id, pia.email, pia.phone]);
    const ws = (await makeWorkspace('alice', {})).id;
    await adminSql(`insert into public.workspace_members (workspace_id, user_id, role) values ($1, $2, 'member')`, [ws, pia.id]);
    const [{ slug, key }] = (await adminSql<{ slug: string; key: string }>(`select slug, key from public.workspaces where id = $1`, [ws])) as [{ slug: string; key: string }];
    const table = await makeTable(ws, 'alice', 'accounts', [colReq('text', { key: 'code' }), colReq('member', { key: 'assignee' })]);
    await makeRowsBulk(await toTableMeta(table), 12);
    // one data row made and assigned by PIA, who is a member and so a person of the export
    const meta = await toTableMeta(table);
    const [assignee] = await adminSql<{ physical_name: string }>(`select physical_name from public.data_columns where table_id = $1 and key = 'assignee'`, [table.id]);
    await adminSql(`update "${meta.schema}"."${meta.physicalName}" set created_by = $1, updated_by = $1, "${assignee!.physical_name}" = $1 where row_no = 1`, [pia.id]);
    await adminSql(`insert into private.workspace_keys (workspace_id, version, wrapped_dek, kek_name) values ($1, 1, '\\x0102030405', 'fixture-kek') on conflict do nothing`, [ws]);
    const s: Src = { ws, slug, key, dir: '', pia, accounts: table.id };
    if (rich) await seedRich(s, table.id);
    await adminSql(`update public.workspaces set status = 'suspended', status_reason = 'fixture', status_changed_at = now() where id = $1`, [ws]);
    s.catalog = await schemaCatalog(ws);
    s.rows = {};
    for (const [name, sql] of Object.entries(VALUE_TABLES)) s.rows[name] = await adminSql(sql, [ws]);
    s.historyRows = Number((await adminSql<{ n: string }>(`select count(*) as n from public.row_history where workspace_id = $1 and table_id = $2`, [ws, table.id]))[0]!.n);
    const root = await mkdtemp(path.join(os.tmpdir(), 'wb-import-'));
    roots.push(root);
    s.dir = `${root}/out`;
    const c = await adminClient();
    try {
      await exportWorkspace(c, { slug, outDir: s.dir });
    } finally {
      c.release();
    }
    made.push(s);
    return s;
  };

  /** Rows compared by value before and after (no user id is mapped in these tests, so every column is the same). */
  const VALUE_TABLES: Record<string, string> = {
    rules: `select id, key, name, kind, archived_at is not null as archived from public.rules where workspace_id = $1 order by key`,
    ruleVersions: `select rule_id, version_no, status, content_hash from public.rule_versions where workspace_id = $1 order by rule_id, version_no`,
    manual: `select id, kind, state, requested_by, decided_by, decided_at is not null as decided, decision_note, entry_id, payload_hash from public.ledger_manual_requests where workspace_id = $1 order by id`,
    accounts: `select id, key, label, system from public.ledger_accounts where workspace_id = $1 order by key`,
    runs: `select run_no, status, workflow_id from public.workflow_runs where workspace_id = $1 order by run_no`,
  };

  const seedRich = async (s: Src, accounts: string): Promise<void> => {
    const { ws } = s;
    // a self link, and two tables that link each other: the keys of a link column come after the rows
    const orders = await makeTable(ws, 'alice', 'orders', [colReq('text', { key: 'ref' }), colReq('link', { key: 'account', linkTableId: accounts })]);
    const self = await as('alice').post(`/v1/tables/${orders.id}/columns`).send(colReq('link', { key: 'parent', linkTableId: orders.id }));
    expect(self.status).toBeLessThan(300);
    await makeRowsBulk(await toTableMeta(orders), 6);
    const alpha = await makeTable(ws, 'alice', 'alpha', [colReq('text', { key: 'name' })]);
    const beta = await makeTable(ws, 'alice', 'beta', [colReq('text', { key: 'name' }), colReq('link', { key: 'alpha', linkTableId: alpha.id })]);
    expect((await as('alice').post(`/v1/tables/${alpha.id}/columns`).send(colReq('link', { key: 'beta', linkTableId: beta.id }))).status).toBeLessThan(300);
    await makeRowsBulk(await toTableMeta(alpha), 3);
    await makeRowsBulk(await toTableMeta(beta), 3);
    // a code sequence column: three rows, AAAA0001 to AAAA0003
    const tickets = await makeTable(ws, 'alice', 'tickets', [{ key: 'code', label: 'Code', type: 'code_sequence', options: { pattern: 'AAAA0000' } }, colReq('text', { key: 'name' })]);
    for (let i = 0; i < 3; i++) expect((await as('alice').post(`/v1/tables/${tickets.id}/rows`).send({ values: { name: `t${i}` } })).status).toBe(201);
    // a published workflow with a run that finished (its run sequence moves past 4), an invoker, a connector
    const wf = await makeWorkflow(ws, 'alice', {
      key: 'quiet',
      states: [{ key: 'start', name: 'Start', kind: 'initial' }, { key: 'done', name: 'Done', kind: 'final' }],
      transitions: [{ key: 'finish', name: 'Finish', fromStateKey: 'start', toStateKey: 'done' }],
    });
    for (const n of [3, 4]) {
      await adminSql(`insert into public.workflow_runs (workspace_id, run_no, workflow_id, version_id, status, completed_at) values ($1, $2, $3, $4, 'completed', now())`, [ws, n, wf.workflowId, wf.versionId]);
    }
    await adminSql(`insert into public.invokers (workspace_id, workflow_id, kind, mode, config) values ($1, $2, 'webhook', 'start', '{}'::jsonb)`, [ws, wf.workflowId]);
    await makeConnector(ws, { key: 'billing', baseUrl: 'https://api.example.test/v1', authType: 'none' });
    // a published rule, and a rule that was archived (a trigger refuses an archived rule on insert: it is set after its versions)
    for (const [key, archived] of [['fee', false], ['old', true]] as const) {
      const [rule] = await adminSql<{ id: string }>(`insert into public.rules (workspace_id, key, name, kind) values ($1, $2, $2, 'expression') returning id`, [ws, key]);
      await adminSql(
        `insert into public.rule_versions (workspace_id, rule_id, version_no, status, effective_from, inputs, params, body, output, tests, content_hash) values ($1, $2, 1, 'published', '2020-01-01', '{}', '{}', '1', '{"type":"number"}', '[]', $3)`,
        [ws, rule!.id, `h_${key}`],
      );
      // a draft too: only a draft makes the trigger refuse an insert of the archived rule, so the import must insert the rule first and archive it last
      if (archived) await adminSql(`insert into public.rule_versions (workspace_id, rule_id, status, inputs, params, body, output, tests, content_hash) values ($1, $2, 'draft', '{}', '{}', '2', '{"type":"number"}', '[]', 'd_old')`, [ws, rule!.id]);
      if (archived) await adminSql(`update public.rules set archived_at = now() where id = $1`, [rule!.id]);
    }
    // a ledger whose seq order is not its id order, and manual requests in each state
    await adminSql(`insert into public.ledger_buckets (workspace_id, key, label, currency, allow_negative) values ($1, 'payable', 'Payable', 'INR', true)`, [ws]);
    await adminSql(`insert into public.ledger_accounts (workspace_id, key, label) values ($1, 'cust_1', 'Customer'), ($1, 'clearing', 'Clearing')`, [ws]);
    await postEntry(ws, 'ffffffff-0000-7000-8000-000000000001', 'first', 5);
    await postEntry(ws, '00000000-0000-7000-8000-000000000002', 'second', 7);
    // the decider is not the requester (a four-eyes check): the workspace's owner decides
    const [{ owner }] = (await adminSql<{ owner: string }>(`select owner_id::text as owner from public.workspaces where id = $1`, [ws])) as [{ owner: string }];
    const hashOf = (state: string): string => createHash('sha256').update(state).digest('hex');
    const request = async (state: 'pending' | 'cancelled' | 'rejected' | 'approved'): Promise<void> => {
      const id = randomUUID();
      const payload = JSON.stringify({ amount: 1 });
      await adminSql(`insert into public.ledger_manual_requests (workspace_id, id, kind, payload, reason, requested_by, state, payload_hash) values ($1, $2, 'post', $3::jsonb, 'fixture', $4, 'pending', $5)`, [ws, id, payload, s.pia.id, hashOf(state)]);
      if (state === 'cancelled') await adminSql(`update public.ledger_manual_requests set state = 'cancelled', decision_note = 'no' where id = $1`, [id]);
      if (state === 'rejected') await adminSql(`update public.ledger_manual_requests set state = 'rejected', decided_by = $2, decision_note = 'no' where id = $1`, [id, owner]);
      if (state === 'approved') {
        const entry = randomUUID();
        await postEntry(ws, entry, `manual:${id}`, 2, { by: owner, hash: hashOf(state) });
        await adminSql(`update public.ledger_manual_requests set state = 'approved', decided_by = $2, entry_id = $3 where id = $1`, [id, owner, entry]);
      }
    };
    for (const state of ['pending', 'cancelled', 'rejected', 'approved'] as const) await request(state);
  };

  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    for (const dir of roots) await rm(dir, { recursive: true, force: true });
    for (const s of made) {
      await detach(s);
      await forget(s);
    }
    await dropCreatedWorkspaces();
    await t?.close();
  });

  const fail = async <T>(p: Promise<T>): Promise<T> => {
    try {
      return await p;
    } catch (e) {
      throw e instanceof MoveError ? new Error(`${e.code}: ${e.message}`) : e;
    }
  };
  const refusal = async (p: Promise<unknown>): Promise<{ code: string; message: string }> => {
    try {
      await p;
    } catch (e) {
      if (e instanceof MoveError) return { code: e.code, message: e.message };
      throw e;
    }
    return { code: 'none', message: '' };
  };
  /** A copy of the export with `edit` applied to its manifest (and to a file, whose hash is then written into the manifest). */
  const variant = async (s: Src, edit: (m: Manifest, file: (name: string, change: (text: string) => string) => Promise<void>, dir: string) => void | Promise<void>): Promise<string> => {
    const dir = `${path.dirname(s.dir)}/v-${randomUUID().slice(0, 6)}`;
    await cp(s.dir, dir, { recursive: true });
    const m = JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8')) as Manifest;
    const file = async (name: string, change: (text: string) => string): Promise<void> => {
      await writeFile(path.join(dir, name), change(await readFile(path.join(dir, name), 'utf8')));
      m.files[name] = await fileSha256(path.join(dir, name));
    };
    await edit(m, file, dir);
    await writeFile(path.join(dir, 'manifest.json'), JSON.stringify(m, null, 2));
    return dir;
  };
  /** A copy of the export in which one table file is changed and the manifest's count and checksum of it are made to match (so only the load can tell). */
  const retable = async (s: Src, table: string, change: (lines: string[]) => string[]): Promise<string> => {
    const dir = await variant(s, async (_m, file) => {
      await file(`tables/${table}.ndjson`, (x) => `${change(x.split('\n').filter((l) => l !== '')).join('\n')}\n`);
    });
    const lines = (await readFile(path.join(dir, `tables/${table}.ndjson`), 'utf8')).split('\n').filter((l) => l !== '');
    const m = JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8')) as Manifest;
    const hasher = new TableHasher(checksumSkip(table));
    for (const line of lines) hasher.add(line);
    const sum = hasher.done();
    m.tables[table] = { ...m.tables[table]!, rows: sum.count, sha256: sum.sha256 };
    await writeFile(path.join(dir, 'manifest.json'), JSON.stringify(m, null, 2));
    return dir;
  };
  const NEW = (s: Src): Partial<ImportOptions> => ({ slug: `${s.slug}-n${randomUUID().slice(0, 4)}`, key: `${s.key}_n${randomUUID().slice(0, 4)}` });
  const counts = async () => ({
    workspaces: (await adminSql<{ n: string }>('select count(*) as n from public.workspaces'))[0]!.n,
    schemas: (await adminSql<{ n: string }>(`select count(*) as n from pg_namespace where nspname like 'data\\_%'`))[0]!.n,
    keys: (await adminSql<{ n: string }>('select count(*) as n from private.workspace_keys'))[0]!.n,
    users: (await adminSql<{ n: string }>('select count(*) as n from identity.users'))[0]!.n,
  });
  /** A refusal that leaves nothing behind: the workspaces, the data schemas, the key rows and the users are as they were. */
  const untouched = async (p: Promise<unknown>): Promise<{ code: string; message: string }> => {
    const before = await counts();
    const r = await refusal(p);
    expect(await counts()).toEqual(before);
    return r;
  };

  describe('refusals before the transaction (WXI-I1): nothing is kept', () => {
    let s: Src;
    beforeAll(async () => {
      s = await buildSource(false);
    });

    it('a changed byte makes the export damaged', async () => {
      const dir = await variant(s, async (_m, file) => file('tables/public.audit_log.ndjson', (x) => `${x}\n{"extra":1}`).then(() => undefined));
      // the manifest was given the new file hash, but not the row count: the table check refuses
      expect((await untouched(runImport(s, { dir, ...NEW(s) }))).code).toBe('export_damaged');
      const dir2 = await variant(s, () => undefined);
      await writeFile(path.join(dir2, 'people.json'), '[]');
      expect((await untouched(runImport(s, { dir: dir2, ...NEW(s) }))).code).toBe('export_damaged');
    });
    it('a table file that is a symbolic link out of the export is refused', async () => {
      const dir = await variant(s, () => undefined);
      const outside = path.join(path.dirname(s.dir), `outside-${randomUUID().slice(0, 6)}.ndjson`);
      const table = path.join(dir, 'tables/public.audit_log.ndjson');
      await cp(table, outside);
      await rm(table);
      await symlink(outside, table);
      const r = await untouched(runImport(s, { dir, ...NEW(s) }));
      expect(r.code).toBe('export_damaged');
      expect(r.message).toContain('symbolic link');
    });
    it('another platform schema is refused', async () => {
      const dir = await variant(s, (m) => {
        m.schemaFingerprint = '0'.repeat(64);
      });
      expect((await untouched(runImport(s, { dir, ...NEW(s) }))).code).toBe('fingerprint_differs');
    });
    it('an export of an active workspace is refused unless the operator says so (and is then judged on the rest)', async () => {
      const dir = await variant(s, (m) => {
        m.workspaceStatus = 'active';
      });
      const r = await untouched(runImport(s, { dir, ...NEW(s) }));
      expect(r.code).toBe('export_not_suspended');
      expect(r.message).toContain('--allow-active-export');
      // with the opt-in it goes on to the next check: the source workspace is still on this database
      expect((await untouched(runImport(s, { dir, ...NEW(s), allowActiveExport: true }))).code).toBe('role_taken');
    });
    it('runs that were running are refused unless allowed', async () => {
      const dir = await variant(s, (m) => {
        m.activeRuns = 2;
      });
      expect((await untouched(runImport(s, { dir, ...NEW(s) }))).code).toBe('active_runs');
      expect((await untouched(runImport(s, { dir, ...NEW(s), allowActiveRuns: true }))).code).toBe('role_taken');
    });
    it('a key-encryption key the target does not know is refused before anything is written', async () => {
      const r = await untouched(runImport(s, { ...NEW(s), knownKeks: ['local:v1'] }));
      expect(r.code).toBe('unknown_kek');
      expect(r.message).not.toContain('fixture-kek');
    });
    it('the key names are those of the rows that go in, not the ones the manifest lists', async () => {
      const dir = await variant(s, (_m, file) => file('keys.json', (x) => x.replaceAll('fixture-kek', 'rogue-kek')) as unknown as void);
      const r = await untouched(runImport(s, { dir, ...NEW(s) }));
      expect(r.code).toBe('unknown_kek');
      expect(r.message).not.toContain('rogue-kek');
    });
    it('a key row of another workspace is refused, and the other workspace gets no key', async () => {
      const other = (await makeWorkspace('alice', {})).id;
      const before = (await adminSql<{ n: string }>('select count(*) as n from private.workspace_keys where workspace_id = $1', [other]))[0]!.n;
      const dir = await variant(s, (_m, file) =>
        file('keys.json', (x) => {
          const rows = JSON.parse(x) as Record<string, unknown>[];
          rows.push({ ...rows[0]!, workspace_id: other, version: 99 });
          return JSON.stringify(rows);
        }) as unknown as void,
      );
      const r = await untouched(runImport(s, { dir, ...NEW(s), execute: true }));
      expect(r.code).toBe('key_foreign_workspace');
      expect(r.message).not.toContain(other);
      expect((await adminSql<{ n: string }>('select count(*) as n from private.workspace_keys where workspace_id = $1', [other]))[0]!.n).toBe(before);
    });
    it('a taken slug says it may belong to a workspace scheduled for deletion', async () => {
      const r = await untouched(runImport(s, { ...NEW(s), slug: s.slug }));
      expect(r.code).toBe('slug_taken');
      expect(r.message).toContain('scheduled for deletion');
    });
    it('a taken key, an existing data schema and an existing workspace role are refused, the last with its remedy', async () => {
      expect((await untouched(runImport(s, { ...NEW(s), key: s.key }))).code).toBe('key_taken');
      const k = `zz${randomUUID().slice(0, 6)}`;
      const squatter = randomUUID(); // a workspace id that stands for the key `k`, so the schema name still comes from the seam
      rememberWorkspaceKey(squatter, k);
      await adminSql(`create schema ${dataSchemaOf(squatter)}`);
      try {
        expect((await untouched(runImport(s, { ...NEW(s), key: k }))).code).toBe('schema_taken');
      } finally {
        await adminSql(`drop schema ${dataSchemaOf(squatter)}`);
      }
      const r = await untouched(runImport(s, NEW(s)));
      expect(r.code).toBe('role_taken');
      expect(r.message).toContain('another server');
    });
    it('a login other than the owner login is refused', async () => {
      const c = await adminClient();
      try {
        expect((await untouched(importWorkspace(c, { dir: s.dir, ...NEW(s), slug: 'x-y', name: 'X', knownKeks: ['fixture-kek'] } as ImportOptions))).code).toBe('login_lacks_right');
      } finally {
        c.release();
      }
    });
  });

  describe('refusals inside the transaction roll it back (WXI-I1, I6)', () => {
    let s: Src;
    beforeAll(async () => {
      s = await buildSource(true);
    });
    beforeEach(async () => {
      await detach(s);
    });
    afterEach(async () => {
      await detach(s);
    });

    it('a row id that exists stops the load partway (after the earlier tables are in) and rolls everything back', async () => {
      // the ledger buckets are keyed by (workspace, id), so no other workspace can hold the id: the same row twice in the file does it
      const table = 'public.ledger_buckets';
      const dir = await retable(s, table, (lines) => [...lines, lines[0]!]);
      const before = await adminSql<{ n: string }>(`select count(*) as n from public.ledger_buckets`);
      const r = await untouched(runImport(s, { dir, ...NEW(s) }));
      expect(r.code).toBe('id_exists');
      expect(r.message).toContain(table);
      expect(await adminSql(`select count(*) as n from public.ledger_buckets`)).toEqual(before);
    });
    it('a dry run refuses an entry whose lines do not balance (the deferred check runs before the commit would)', async () => {
      // `ledger_check_entry` is a deferred constraint trigger: only `SET CONSTRAINTS ALL IMMEDIATE` makes a dry run see what the commit would
      const table = 'public.ledger_lines';
      const dir = await retable(s, table, (lines) => {
        const row = JSON.parse(lines[0]!) as { amount_minor: number };
        return [JSON.stringify({ ...row, amount_minor: row.amount_minor + 1 }), ...lines.slice(1)];
      });
      const r = await untouched(runImport(s, { dir, ...NEW(s) }));
      expect(r.code).toBe('verify_failed');
      expect(r.message).toContain('ledger_unbalanced');
    });
    it('a key row that is not what the file said when read back fails the import', async () => {
      // the key rows are read back like every table: the read of the target is made to return a changed byte
      const c = await ownerClient();
      const before = await counts();
      try {
        const seen = {
          query: async (sql: string, params?: unknown[]) => {
            const res = await c.query(sql, params);
            return sql.includes('from private.workspace_keys k') ? { ...res, rows: res.rows.map((x: { r: string }) => ({ r: x.r.replace('"version"', '"versioN"') })) } : res;
          },
        };
        const r = await refusal(importWorkspace(seen as never, { dir: s.dir, slug: `${s.slug}-copy`, name: 'Imported', ...NEW(s), execute: true, knownKeks: ['fixture-kek'] }));
        expect(r.code).toBe('verify_failed');
        expect(r.message).toContain('private.workspace_keys');
      } finally {
        await c.end();
      }
      expect(await counts()).toEqual(before);
    });
    it('a person matched by email alone stops the import (counts only)', async () => {
      const dir = await variant(s, (_m, file) => file('people.json', (x) => x.replace(s.pia.phone, '+15550100999')) as unknown as void);
      const r = await untouched(runImport(s, { dir, ...NEW(s) }));
      expect(r.code).toBe('person_refused');
      expect(r.message).toContain('email_only_match: 1');
      expect(r.message).not.toContain(s.pia.email);
      expect(r.message).not.toContain('+15550100999');
    });
    it('a person the helper refuses (a phone and an email of two different users) stops the import', async () => {
      const other: Person = { id: randomUUID(), email: `other.${randomUUID().slice(0, 8)}@example.test`, phone: '+15550100998' };
      await adminSql(`delete from identity.users where phone_number = $1 or email = $2`, [other.phone, other.email]);
      await adminSql(`insert into identity.users (id, email, email_verified, name, phone_number, phone_number_verified) values ($1, $2, true, 'Other', $3, true)`, [other.id, other.email, other.phone]);
      try {
        const dir = await variant(s, (_m, file) =>
          file('people.json', (x) => {
            const people = JSON.parse(x) as Person[];
            people.push({ id: randomUUID(), phone: s.pia.phone, email: other.email });
            return JSON.stringify(people);
          }) as unknown as void,
        );
        const r = await untouched(runImport(s, { dir, ...NEW(s) }));
        expect(r.code).toBe('person_refused');
        expect(r.message).not.toContain(other.email);
        expect(r.message).not.toContain(other.phone);
      } finally {
        await adminSql('delete from identity.users where id = $1', [other.id]);
      }
    });
    it('two source people that are one person on the target stop the import (counts only)', async () => {
      const second = randomUUID();
      const dir = await variant(s, (_m, file) =>
        file('people.json', (x) => {
          const people = JSON.parse(x) as Person[];
          people.push({ id: second, phone: s.pia.phone, email: s.pia.email });
          return JSON.stringify(people);
        }) as unknown as void,
      );
      const r = await untouched(runImport(s, { dir, ...NEW(s) }));
      expect(r.code).toBe('user_map_many_to_one');
      expect(r.message).not.toContain(s.pia.email);
    });
  });

  describe('a workspace id that exists on the target (WXI-I1)', () => {
    it('is refused inside the transaction, which leaves nothing (its schema and role are gone, its row is not)', async () => {
      const s = await buildSource(false);
      await adminSql(`drop schema ${dataSchemaOf(s.ws)} cascade`);
      await adminSql(`drop role wb_ws_${s.ws.replaceAll('-', '')}`);
      try {
        const r = await untouched(runImport(s, NEW(s)));
        expect(r).toMatchObject({ code: 'id_exists' });
        expect(r.message).not.toContain(s.ws);
        expect(await exists(s)).toBe(true);
      } finally {
        await detach(s);
      }
    });
  });

  describe('the import (WXI-I3 to I8)', () => {
    let s: Src;
    let result: ImportResult;
    let lines: string[];
    let sequencesChanged: string[];
    let metadataMove = 0;
    const sequences = async () => Object.fromEntries((await adminSql<{ s: string; v: string | null }>(`select schemaname || '.' || sequencename as s, last_value::text as v from pg_sequences order by 1`)).map((r) => [r.s, r.v]));
    beforeAll(async () => {
      s = await buildSource(true);
      await detach(s);
      const snap = async () => ({
        catalog: await adminSql(CATALOG_SQL),
        tables: Object.fromEntries(
          await Promise.all(
            (await adminSql<{ t: string }>(`select table_schema || '.' || table_name as t from information_schema.tables where table_schema in ('public', 'private') and table_type = 'BASE TABLE' order by 1`)).map(async ({ t }) => [t, (await adminSql<{ n: string }>(`select count(*) as n from ${t}`))[0]!.n] as const),
          ),
        ),
        users: (await adminSql<{ n: string }>('select count(*) as n from identity.users'))[0]!.n,
      });
      const before = { ...(await snap()), sequences: await sequences() };
      const dry = await fail(runImport(s));
      expect(dry.r.dryRun).toBe(true);
      expect(await gone(s)).toBe(true);
      const after = { ...(await snap()), sequences: await sequences() };
      const { sequences: sb, ...restBefore } = before;
      const { sequences: sa, ...restAfter } = after;
      expect(restAfter).toEqual(restBefore);
      // the one sequence a dry run may move: the platform's metadata version (a rollback does not return a sequence)
      sequencesChanged = Object.keys(sa).filter((k) => sa[k] !== sb[k]);
      // bounded: the dry run is one transaction, so it moves the metadata version by a few (one per metadata row it wrote), not by thousands
      metadataMove = Number(sa['private.metadata_version_seq'] ?? 0) - Number(sb['private.metadata_version_seq'] ?? 0);
      expect(dry.lines.join('\n')).toContain('data table');
      ({ r: result, lines } = await fail(runImport(s, { execute: true })));
    });

    it('a dry run changes nothing but the one sequence it may move', () => {
      expect(metadataMove).toBeLessThanOrEqual(3);
      expect(sequencesChanged.filter((k) => k !== 'private.metadata_version_seq')).toEqual([]);
    });
    it('the real import commits the workspace suspended, with the counts it reports', async () => {
      expect(result.dryRun).toBe(false);
      expect(result.keyRows).toBe(1);
      expect(result.dataTables).toBe(Number((await adminSql<{ n: string }>(`select count(*) as n from public.data_tables where workspace_id = $1`, [s.ws]))[0]!.n));
      expect(result.people.mapped).toBe(0);
      expect(lines.join('\n')).not.toContain(s.pia.email);
      expect(await adminSql(`select status, slug, key from public.workspaces where id = $1`, [s.ws])).toEqual([{ status: 'suspended', slug: `${s.slug}-copy`, key: s.key }]);
    });

    it('the imported workspace exports to the same rows, the same data and the same derived tables (the switched-off tables aside)', async () => {
      const source = await exportDirOf(s.dir);
      const again = `${path.dirname(s.dir)}/again`;
      const c = await adminClient();
      try {
        await exportWorkspace(c, { slug: `${s.slug}-copy`, outDir: again });
      } finally {
        c.release();
      }
      const back = await exportDirOf(again);
      const off = ['public.connectors', 'public.invokers'];
      const pick = (m: Manifest) => Object.fromEntries(Object.entries(m.tables).filter(([k]) => !off.includes(k)).map(([k, v]) => [k, [v.rows, v.sha256]]));
      expect(Object.keys(pick(source)).length).toBeGreaterThan(40);
      expect(pick(back)).toEqual(pick(source));
      expect(back.data.tables.map((d) => [d.id, d.rows, d.sha256])).toEqual(source.data.tables.map((d) => [d.id, d.rows, d.sha256]));
      expect(back.derived).toEqual(source.derived);
      expect(source.derived['public.ledger_balances']!.rows).toBeGreaterThan(0);
    });

    it('the replayed data schema has the same columns, constraints (links, a self link, a two-way link), indexes, triggers, policies, sequences, grants, owners and role as the source\'s', async () => {
      const after = await schemaCatalog(s.ws);
      expect((s.catalog!.columns as unknown[]).length).toBeGreaterThan(20);
      expect((s.catalog!.triggers as unknown[]).length).toBeGreaterThan(0);
      expect((s.catalog!.role as unknown[]).length).toBe(1);
      expect((s.catalog!.constraints as { def: string }[]).filter((c) => /FOREIGN KEY/.test(c.def)).length).toBeGreaterThanOrEqual(4);
      for (const part of Object.keys(s.catalog!) as (keyof NonNullable<Src['catalog']>)[]) expect({ part, rows: after[part] }).toEqual({ part, rows: s.catalog![part] });
    });

    it('ledger entries keep their seq order, which is not their id order', async () => {
      const rows = await adminSql<{ idempotency_key: string; id: string }>(`select idempotency_key, id from public.ledger_entries where workspace_id = $1 order by seq`, [s.ws]);
      expect(rows.slice(0, 2).map((r) => r.idempotency_key)).toEqual(['first', 'second']);
      expect(rows[0]!.id > rows[1]!.id).toBe(true);
      expect(Number((await adminSql<{ n: string }>(`select last_seq as n from public.ledger_counters where workspace_id = $1`, [s.ws]))[0]!.n)).toBe(rows.length);
    });

    it('archived rules stay archived and the rest of the rule rows are the source\'s', async () => {
      const after = await adminSql(VALUE_TABLES.rules!, [s.ws]);
      expect(after).toEqual(s.rows!.rules);
      expect((after as { key: string; archived: boolean }[]).map((r) => [r.key, r.archived])).toEqual([['fee', false], ['old', true]]);
      expect(await adminSql(VALUE_TABLES.ruleVersions!, [s.ws])).toEqual(s.rows!.ruleVersions);
    });

    it('the system account @external arrives once, with the id the export names (the workspace trigger does not add its own)', async () => {
      const after = (await adminSql(VALUE_TABLES.accounts!, [s.ws])) as { key: string; system: boolean }[];
      expect(after).toEqual(s.rows!.accounts);
      expect(after.filter((a) => a.key === '@external' && a.system)).toHaveLength(1);
    });

    it('manual ledger requests keep their state, decision and entry (pending, cancelled, rejected and approved)', async () => {
      const after = (await adminSql(VALUE_TABLES.manual!, [s.ws])) as { state: string; entry_id: string | null; decided: boolean }[];
      expect(after).toEqual(s.rows!.manual);
      expect(after.map((r) => r.state).sort()).toEqual(['approved', 'cancelled', 'pending', 'rejected']);
      expect(after.find((r) => r.state === 'approved')!.entry_id).not.toBeNull();
      expect(after.find((r) => r.state === 'pending')!.decided).toBe(false);
    });

    it('a published workflow arrives published, with its graph and its runs; the connector and the invoker arrive switched off; the key rows are as exported', async () => {
      expect(await adminSql(`select status, published_at is not null as at from public.workflow_versions where workspace_id = $1 order by created_at`, [s.ws])).toEqual([{ status: 'published', at: true }]);
      expect(Number((await adminSql<{ n: string }>(`select count(*) as n from public.states where workspace_id = $1`, [s.ws]))[0]!.n)).toBe(2);
      expect(await adminSql(VALUE_TABLES.runs!, [s.ws])).toEqual(s.rows!.runs);
      expect(await adminSql(`select enabled from public.connectors where workspace_id = $1`, [s.ws])).toEqual([{ enabled: false }]);
      expect(await adminSql(`select enabled from public.invokers where workspace_id = $1`, [s.ws])).toEqual([{ enabled: false }]);
      expect(await adminSql(`select version, kek_name, encode(wrapped_dek, 'hex') as dek from private.workspace_keys where workspace_id = $1`, [s.ws])).toEqual([{ version: 1, kek_name: 'fixture-kek', dek: '0102030405' }]);
    });

    it('loads rows before the data-table triggers: the creator and the member cell are the source\'s, and no second history row was written', async () => {
      const rows = await adminSql<{ created_by: string }>(`select created_by::text from "${dataSchemaOf(s.ws)}"."${(await adminSql<{ physical_name: string }>(`select physical_name from public.data_tables where id = $1`, [s.accounts]))[0]!.physical_name}" where row_no = 1`);
      expect(rows[0]!.created_by).toBe(s.pia.id);
      const hist = await adminSql<{ n: string }>(`select count(*) as n from public.row_history where workspace_id = $1 and table_id = $2`, [s.ws, s.accounts]);
      expect(Number(hist[0]!.n)).toBe(s.historyRows);
    });

    it('the row number, code and run sequences continue past the loaded rows (the next row does not collide)', async () => {
      const c = await ownerClient();
      try {
        const table = async (name: string) => (await adminSql<{ id: string; physical_name: string }>(`select id, physical_name from public.data_tables where workspace_id = $1 and name = $2`, [s.ws, name]))[0]!;
        const accounts = await table('accounts');
        const tickets = await table('tickets');
        const codeCol = (await adminSql<{ physical_name: string }>(`select physical_name from public.data_columns where table_id = $1 and key = 'code'`, [tickets.id]))[0]!.physical_name;
        const nameCol = (await adminSql<{ physical_name: string }>(`select physical_name from public.data_columns where table_id = $1 and key = 'name'`, [tickets.id]))[0]!.physical_name;
        await c.query('begin');
        await c.query('set local role wb_ddl');
        const max = Number((await c.query(`select max(row_no) as m from "${dataSchemaOf(s.ws)}"."${accounts.physical_name}"`)).rows[0]!.m);
        // an insert as the owner login into the suspended workspace works, and takes the next row number
        const a = await c.query(`insert into "${dataSchemaOf(s.ws)}"."${accounts.physical_name}" (id) values (gen_random_uuid()) returning row_no`);
        // a sequence is not rolled back: an insert refused elsewhere may have used a value, so the next one is past the loaded rows, not exactly max + 1
        expect(Number(a.rows[0]!.row_no)).toBeGreaterThan(max);
        const codeId = (await adminSql<{ id: string }>(`select id from public.data_columns where table_id = $1 and key = 'code'`, [tickets.id]))[0]!.id;
        const code = await c.query(`select private.code_seq_next($1::regclass, 'AAAA0000') as code`, [`"${dataSchemaOf(s.ws)}"."cs_${codeId.replaceAll('-', '')}"`]);
        expect(code.rows[0]!.code).toBe('AAAA0004');
        const wf = (await adminSql<{ workflow_id: string }>(`select distinct workflow_id from public.workflow_runs where workspace_id = $1`, [s.ws]))[0]!.workflow_id;
        const seq = (await c.query(`select nextval($1::regclass) as n`, [`"${dataSchemaOf(s.ws)}"."s_wf_${wf.replaceAll('-', '')}"`])).rows[0]!.n;
        expect(Number(seq)).toBe(5);
        await c.query('rollback');
      } finally {
        await c.end();
      }
    });

    it('the app role cannot write into the suspended workspace', async () => {
      const c = await ownerClient();
      try {
        const accounts = (await adminSql<{ physical_name: string }>(`select physical_name from public.data_tables where workspace_id = $1 and name = 'accounts'`, [s.ws]))[0]!;
        expect(await adminSql(`select status from public.workspaces where id = $1`, [s.ws])).toEqual([{ status: 'suspended' }]);
        const insert = `insert into "${dataSchemaOf(s.ws)}"."${accounts.physical_name}" (id) values (gen_random_uuid())`;
        // the plan's pair: the same insert works as the owner login (wb_ddl) and fails as the app role, which only the suspension explains
        await c.query('begin');
        await c.query('set local role wb_ddl');
        await expect(c.query(insert)).resolves.toMatchObject({ rowCount: 1 });
        await c.query('rollback');
        await c.query('begin');
        await c.query('set local role wb_app');
        await expect(c.query(insert)).rejects.toMatchObject({ code: expect.stringMatching(/^(42501|PT\d+)$/) });
        await c.query('rollback');
      } finally {
        await c.end();
      }
    });

    describe('verify (WXI-I6) reads every table back and names the table and two counts, never a value', () => {
      let manifest: Manifest;
      let shared: Record<string, { count: number; sha256: string }>;
      let data: Record<string, { count: number; sha256: string }>;
      beforeAll(async () => {
        const again = `${path.dirname(s.dir)}/verify-again`;
        const c = await adminClient();
        try {
          await exportWorkspace(c, { slug: `${s.slug}-copy`, outDir: again });
        } finally {
          c.release();
        }
        manifest = await exportDirOf(again);
        shared = Object.fromEntries(Object.entries(manifest.tables).map(([k, v]) => [k, { count: v.rows, sha256: v.sha256 }]));
        data = Object.fromEntries(manifest.data.tables.map((d) => [d.id, { count: d.rows, sha256: d.sha256 }]));
      });
      /** Runs `verifyImport` as the owner login inside a transaction that is rolled back, after `change` altered the target. */
      const verify = async (over: { shared?: typeof shared; data?: typeof data; manifest?: Manifest; change?: (c: Client) => Promise<void> } = {}): Promise<{ code: string; message: string }> => {
        const c = await ownerClient();
        try {
          await c.query('begin');
          await over.change?.(c);
          const { replayTables } = await rebuildTables(c);
          return await refusal(verifyImport(c, { ws: s.ws, manifest: over.manifest ?? manifest, shared: over.shared ?? shared, data: over.data ?? data, tables: replayTables, batch: 100 }));
        } finally {
          await c.query('rollback');
          await c.end();
        }
      };
      const rebuildTables = async (c: Client) => {
        const { planTable } = await import('../../src/cli/workspace-move/replay-schema');
        const ts = (await adminSql<Record<string, unknown>>(`select * from public.data_tables where workspace_id = $1 order by id`, [s.ws])) as never[];
        const cs = (await adminSql<Record<string, unknown>>(`select * from public.data_columns where workspace_id = $1`, [s.ws])) as never[];
        void c;
        const names = new Map((ts as { id: string; physical_name: string }[]).map((x) => [x.id, { id: x.id, schema: `${dataSchemaOf(s.ws)}`, physicalName: x.physical_name }]));
        return { replayTables: (ts as { id: string; physical_name: string }[]).map((x) => planTable(s.ws, `${dataSchemaOf(s.ws)}`, x as never, (cs as { table_id: string }[]).filter((y) => y.table_id === x.id) as never, names as never)) };
      };

      it('passes on the imported workspace', async () => {
        expect(await verify()).toEqual({ code: 'none', message: '' });
      });
      it('a removed row of a shared table fails it, with the table and two counts', async () => {
        const r = await verify({ change: async (c) => void (await c.query(`delete from public.workflow_runs where workspace_id = $1`, [s.ws])) });
        expect(r.code).toBe('verify_failed');
        expect(r.message).toMatch(/table public\.\w+: \d+ rows on the target, \d+ expected/);
        expect(r.message).not.toContain(s.pia.email);
      });
      it('a changed byte of a shared table fails it (same count, other checksum)', async () => {
        const r = await verify({ change: async (c) => void (await c.query(`update public.rules set name = name || 'x' where workspace_id = $1 and key = 'fee'`, [s.ws])) });
        expect(r.code).toBe('verify_failed');
        expect(r.message).toContain('table public.rules: ');
        expect(r.message).toContain('differ from the export');
      });
      it('a changed byte of a data table, and a removed row of one, fail it', async () => {
        const accounts = (await adminSql<{ physical_name: string }>(`select physical_name from public.data_tables where id = $1`, [s.accounts]))[0]!.physical_name;
        const rel = `"${dataSchemaOf(s.ws)}"."${accounts}"`;
        const byte = await verify({ change: async (c) => void (await c.query(`set local role wb_ddl`).then(() => c.query(`update ${rel} set created_at = created_at + interval '1 second' where row_no = 2`)).finally(() => c.query('reset role'))) });
        expect(byte.code).toBe('verify_failed');
        expect(byte.message).toContain(`data table ${s.accounts}: `);
        const gone1 = await verify({ change: async (c) => void (await c.query(`set local role wb_ddl`).then(() => c.query(`delete from ${rel} where row_no = 2`)).finally(() => c.query('reset role'))) });
        expect(gone1.code).toBe('verify_failed');
        expect(gone1.message).toMatch(new RegExp(`data table ${s.accounts}: 11 rows on the target, 12 expected`));
      });
      it('a derived table that differs from the manifest fails it', async () => {
        const m = { ...manifest, derived: { ...manifest.derived, 'public.ledger_balances': { ...manifest.derived['public.ledger_balances']!, sha256: '0'.repeat(64) } } };
        const r = await verify({ manifest: m });
        expect(r.code).toBe('verify_failed');
        expect(r.message).toContain('derived public.ledger_balances: ');
      });
      it('a table of the manifest that was never loaded fails it', async () => {
        const { 'public.rules': _gone, ...rest } = shared;
        const r = await verify({ shared: rest });
        expect(r.code).toBe('verify_failed');
        expect(r.message).toContain('table public.rules: the import did not load it');
        const { [s.accounts]: _d, ...restData } = data;
        expect((await verify({ data: restData })).message).toContain(`data table ${s.accounts}: the import did not load it`);
      });
      it('what the loader wrote is also compared with the manifest where nothing was changed on the way in', async () => {
        // the loader's own sums are right here: only the manifest's entry of the table is not
        const c = await ownerClient();
        try {
          await c.query('begin');
          const r = await refusal(verifyImport(c, { ws: s.ws, manifest: { ...manifest, tables: { ...manifest.tables, 'public.rules': { ...manifest.tables['public.rules']!, sha256: 'x' } } }, shared, data, tables: (await rebuildTables(c)).replayTables, batch: 100, exact: ['public.rules'] }));
          expect(r.code).toBe('verify_failed');
          expect(r.message).toMatch(/table public\.rules against the manifest: \d+ rows, but they differ from the export/);
          // and the same table is not compared with the manifest when it is not in the list
          expect(await refusal(verifyImport(c, { ws: s.ws, manifest: { ...manifest, tables: { ...manifest.tables, 'public.rules': { ...manifest.tables['public.rules']!, sha256: 'x' } } }, shared, data, tables: (await rebuildTables(c)).replayTables, batch: 100, exact: [] }))).toEqual({ code: 'none', message: '' });
        } finally {
          await c.query('rollback');
          await c.end();
        }
      });
    });
  });

  describe('an export without the system account row', () => {
    it('[core] an export without the @external row imports with exactly one @external, as a system account', async () => {
      const s = await buildSource(false);
      await detach(s);
      const dir = await retable(s, 'public.ledger_accounts', (rows) => rows.filter((l) => !l.includes('"@external"')));
      const slug = `${s.slug}-old`;
      const { r } = await runImport(s, { dir, slug, execute: true });
      expect(r.dryRun).toBe(false);
      const got = await adminSql<{ key: string; system: boolean }>(`select a.key, a.system from public.ledger_accounts a join public.workspaces w on w.id = a.workspace_id where w.slug = $1 and a.key = '@external'`, [slug]);
      expect(got).toEqual([{ key: '@external', system: true }]);
    });
  });

  describe('the import settings (P4)', () => {
    it('the session timeouts are lifted for the import transaction only (statement and idle in transaction), after `begin`', async () => {
      const s = await buildSource(false);
      await detach(s);
      const c = await ownerClient();
      const sent: string[] = [];
      const spy = { query: (text: string, values?: unknown[]) => (sent.push(text), c.query(text, values as never)) } as unknown as Client;
      try {
        await importWorkspace(spy, { dir: s.dir, slug: `${s.slug}-copy`, name: 'Imported', knownKeks: ['fixture-kek'] });
      } finally {
        await c.end();
      }
      const begin = sent.indexOf('begin');
      expect(begin).toBeGreaterThan(-1);
      expect(sent.slice(begin)).toEqual(expect.arrayContaining(['set local statement_timeout = 0', 'set local idle_in_transaction_session_timeout = 0']));
      expect(sent.slice(0, begin).some((q) => /timeout/.test(q))).toBe(false);
      expect(sent.at(-1)).toBe('rollback');
    });
  });

  describe('people (WXI-I5)', () => {
    it('a person who is already on the target under another id is linked, and the new id is written in every user place of the rows', async () => {
      const s = await buildSource(false);
      await detach(s);
      await forget(s);
      const other = randomUUID();
      await adminSql(`insert into identity.users (id, email, email_verified, name, phone_number, phone_number_verified) values ($1, $2, true, 'Fixture', $3, true)`, [other, s.pia.email, s.pia.phone]);
      const { r, lines } = await fail(runImport(s, { execute: true }));
      expect(r.people).toEqual({ created: 0, linked: expect.any(Number), mapped: 1 });
      expect(r.mappedIds).toBeGreaterThan(0);
      expect(lines.join('\n')).toMatch(/people: \d+ created, \d+ linked, 1 with another id/);
      expect(lines.join('\n')).not.toContain(s.pia.email);
      expect(await adminSql(`select user_id::text from public.workspace_members where workspace_id = $1 and user_id = any($2::uuid[])`, [s.ws, [s.pia.id, other]])).toEqual([{ user_id: other }]);
      const accounts = (await adminSql<{ physical_name: string }>(`select physical_name from public.data_tables where id = $1`, [s.accounts]))[0]!;
      const [assignee] = await adminSql<{ physical_name: string }>(`select physical_name from public.data_columns where table_id = $1 and key = 'assignee'`, [s.accounts]);
      // the source's update trigger cleared updated_by (no actor): the import keeps what the file holds
      expect(await adminSql(`select created_by::text, updated_by::text, "${assignee!.physical_name}"::text as who from "${dataSchemaOf(s.ws)}"."${accounts.physical_name}" where row_no = 1`)).toEqual([{ created_by: other, updated_by: null, who: other }]);
      await adminSql('delete from identity.users where id = $1', [other]);
    });

    it('a person who is not on the target is created with the id they have on the source', async () => {
      const s = await buildSource(false);
      await detach(s);
      await forget(s);
      const { r } = await fail(runImport(s, { execute: true }));
      expect(r.people).toMatchObject({ created: 1, mapped: 0 });
      expect(await adminSql(`select id::text, email, phone_number from identity.users where id = $1`, [s.pia.id])).toEqual([{ id: s.pia.id, email: s.pia.email, phone_number: s.pia.phone }]);
    });
  });
});
