// Config as code, task 17: rows of config-data tables (the `rows` kind), the data role of a table and the builder's "Config data" switch on the server side.
// Fictional data only. Every row value below that is a canary ("canary-...") must appear nowhere but the rows themselves: not in an error, a deployment
// row, an audit entry or a log line.
import { Body, Controller, HttpCode, Logger, Module, Param, Post } from '@nestjs/common';
import { hashModel, renderPackage, type PackageModel } from '@wb/config-format';
import request from 'supertest';
import type { TenantContext } from '../../src/common/request-context';
import { ApiKeyScope } from '../../src/modules/api-keys/api-key.decorators';
import { ConfigApplyService, type ApplyOptions } from '../../src/modules/config/apply/config-apply.service';
import { ConfigModule } from '../../src/modules/config/config.module';
import { ConfigExportService } from '../../src/modules/config/export/config-export.service';
import { TenantWorkspace } from '../../src/modules/tenant/tenant.decorators';
import { tenantContext } from '../../src/modules/tenant/tenant.guard';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, closeAdminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkflow, makeWorkspace, setColumnLevel, setGrant } from '../support/factories';
import { as } from '../support/http';
import { SEED, type SeedUser } from '../support/tokens';

@Controller('test-config-rows/ws/:ws')
class ApplyProbeController {
  constructor(private readonly apply: ConfigApplyService) {}
  @Post()
  @HttpCode(200)
  @ApiKeyScope('config:apply')
  @TenantWorkspace()
  run(@Param('ws') _ws: string, @Body() body: { model: PackageModel; opts: ApplyOptions }): Promise<unknown> {
    return this.apply.applyModel(tenantContext(), body.model, body.opts);
  }
}
@Module({ imports: [ConfigModule], controllers: [ApplyProbeController] })
class ApplyProbeModule {}

jest.setTimeout(240_000);

let t: TestApp;
let exporter: ConfigExportService;
let svc: ConfigApplyService;
let seq = 0;
const http = () => request(t.app.getHttpServer());
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;
const CANARY = 'canary-rows-7731';

interface W {
  id: string;
  roles: Record<string, string[]>;
  ctx(user?: SeedUser): TenantContext;
  current(): Promise<PackageModel>;
  hash(): Promise<string>;
  go(desired: PackageModel, over?: Partial<ApplyOptions>, who?: SeedUser): ReturnType<ConfigApplyService['applyModel']>;
}

async function newWs(): Promise<W> {
  const id = (await makeWorkspace('alice', { bob: 'admin', carol: 'member' })).id;
  const base = { alice: 'owner', bob: 'admin', carol: 'member' } as Record<string, string>;
  const roles: Record<string, string[]> = {};
  const ctx = (user: SeedUser = 'alice'): TenantContext => ({ workspaceId: id, actor: { kind: 'user', userId: SEED.users[user], roles: roles[user] ?? [base[user] ?? 'member'], attributes: {} }, requestId: `req-cfg-rows-${++seq}` });
  const current = () => exporter.exportModel(ctx());
  const hash = async () => hashModel(renderPackage(await current()));
  const go: W['go'] = async (desired, over = {}, who = 'alice') =>
    svc.applyModel(ctx(who), desired, { planHash: await hash(), approvedBy: SEED.users.bob, deployment: { environment: 'local', commit: 'c0ffee1' }, ...over });
  return { id, roles, ctx, current, hash, go };
}

type Row = Record<string, unknown>;
interface Catalog {
  levels?: Row[];
  perks?: Row[];
}

/** The reference package: levels and perks are config data (perks link to levels), accounts is operational and links to levels. */
function reference(base: PackageModel, rows: Catalog = {}): PackageModel {
  const d = clone(base);
  d.settings.modules = [{ key: 'ref', name: 'Reference', position: 0 }];
  d.tables.levels = {
    table: {
      key: 'levels', module: 'ref', name: 'Levels', singularName: 'Level', position: 0, recordPrefix: 'LVL', titleColumn: 'label', data: 'config', rowKey: 'code',
      columns: [
        { key: 'code', label: 'Code', type: 'text', position: 5, required: true, unique: true },
        { key: 'label', label: 'Label', type: 'text', position: 6, required: true },
        { key: 'rank', label: 'Rank', type: 'number', position: 7, rules: { min: 1 } as never },
      ],
    },
    access: base.tables.levels?.access ?? { grants: [], columns: [] },
    views: {},
    rows: { rows: rows.levels ?? [] },
  } as never;
  d.tables.perks = {
    table: {
      key: 'perks', module: 'ref', name: 'Perks', singularName: 'Perk', position: 1, recordPrefix: 'PRK', titleColumn: 'name', data: 'config', rowKey: 'code',
      columns: [
        { key: 'code', label: 'Code', type: 'text', position: 5, required: true, unique: true },
        { key: 'name', label: 'Name', type: 'text', position: 6 },
        { key: 'level', label: 'Level', type: 'link', position: 7, link: { table: 'levels', onDelete: 'restrict' } },
      ],
    },
    access: base.tables.perks?.access ?? { grants: [], columns: [] },
    views: {},
    rows: { rows: rows.perks ?? [] },
  } as never;
  d.tables.accounts = {
    table: {
      key: 'accounts', module: 'ref', name: 'Accounts', singularName: 'Account', position: 2, recordPrefix: 'ACC', titleColumn: 'name', data: 'operational',
      columns: [
        { key: 'name', label: 'Name', type: 'text', position: 5 },
        { key: 'level', label: 'Level', type: 'link', position: 6, link: { table: 'levels', onDelete: 'restrict' } },
      ],
    },
    access: base.tables.accounts?.access ?? { grants: [], columns: [] },
    views: {},
  } as never;
  return d;
}
const GOLD: Row = { code: 'gold', label: 'Gold', rank: 1 };
const SILVER: Row = { code: 'silver', label: 'Silver', rank: 2 };
const BRONZE: Row = { code: 'bronze', label: 'Bronze', rank: 3 };

const deployments = (ws: string) => adminSql<{ id: string; result: string | null; verify: unknown }>(`select id, result, verify from public.config_deployments where workspace_id = $1 order by started_at, id`, [ws]);
const audit = (ws: string) => adminSql<{ action: string; data: unknown }>(`select action, data from public.audit_log where workspace_id = $1 order by created_at`, [ws]);
const tableId = async (ws: string, key: string): Promise<string> => (await adminSql<{ id: string }>(`select id from public.data_tables where workspace_id = $1 and key = $2`, [ws, key]))[0]!.id;
const physical = async (id: string): Promise<{ rel: string; cols: Map<string, string> }> => {
  const [tbl] = await adminSql<{ physical_name: string; schema: string }>(
    `select t.physical_name, (select 'data_' || w.key from public.workspaces w where w.id = t.workspace_id) as schema from public.data_tables t where t.id = $1`,
    [id],
  );
  const cols = await adminSql<{ key: string; physical_name: string }>(`select key, physical_name from public.data_columns where table_id = $1 and deleted_at is null`, [id]);
  return { rel: `"${tbl!.schema}"."${tbl!.physical_name}"`, cols: new Map(cols.map((c) => [c.key, c.physical_name])) };
};
interface Stored { id: string; archived: boolean; version: number; values: Record<string, unknown> }
/** The rows of a table of the workspace, by row key (code or name), archived ones included. */
async function stored(ws: string, table: string, keyCol = 'code'): Promise<Map<string, Stored>> {
  const id = await tableId(ws, table);
  const { rel, cols } = await physical(id);
  const rows = await adminSql<Record<string, unknown>>(`select * from ${rel} order by created_at, id`);
  const out = new Map<string, Stored>();
  for (const r of rows) {
    const values = Object.fromEntries([...cols].map(([k, p]) => [k, r[p]]));
    out.set(String(values[keyCol]), { id: String(r.id), archived: r.archived_at !== null, version: Number(r.version), values });
  }
  return out;
}
const live = (m: Map<string, Stored>): string[] => [...m].filter(([, v]) => !v.archived).map(([k]) => k).sort();

beforeAll(async () => {
  t = await createTestApp({ imports: [ApplyProbeModule] });
  exporter = t.app.get(ConfigExportService);
  svc = t.app.get(ConfigApplyService);
});
afterEach(() => svc.setTestHook(null));
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
  await closeAdminSql();
});

describe('[platform] config rows: code_sequence columns (MIG1-T6)', () => {
  /** A config table whose rows are keyed by `name` and which has a code_sequence column the database fills. */
  const withTickets = (base: PackageModel, rows: Row[] = []): PackageModel => {
    const d = clone(base);
    d.settings.modules = [{ key: 'ref', name: 'Reference', position: 0 }];
    d.tables.tickets = {
      table: {
        key: 'tickets', module: 'ref', name: 'Tickets', singularName: 'Ticket', position: 0, recordPrefix: 'TKT', titleColumn: 'name', data: 'config', rowKey: 'name',
        columns: [
          { key: 'name', label: 'Name', type: 'text', position: 5, required: true, unique: true },
          { key: 'code', label: 'Code', type: 'code_sequence', position: 6, options: { pattern: 'AAAA0000' } },
        ],
      },
      access: base.tables.tickets?.access ?? { grants: [], columns: [] },
      views: {},
      rows: { rows },
    } as never;
    return d;
  };

  test('export leaves generated codes out of the rows and apply of that export converges', async () => {
    const w = await newWs();
    await w.go(withTickets(await w.current(), [{ name: 'one' }, { name: 'two' }]));
    const first = await stored(w.id, 'tickets', 'name');
    const codes = [...first.values()].map((r) => r.values.code as string).sort();
    expect(codes).toEqual(['AAAA0001', 'AAAA0002']);
    const exported = await w.current();
    expect(exported.tables.tickets!.rows!.rows).toEqual([{ name: 'one' }, { name: 'two' }]);
    expect(JSON.stringify(exported.tables.tickets!.rows)).not.toContain('AAAA');
    // applying the export again changes nothing and keeps the codes
    const again = await w.go(exported);
    expect(again.result).toBe('applied');
    const second = await stored(w.id, 'tickets', 'name');
    expect([...second.values()].map((r) => r.values.code as string).sort()).toEqual(codes);
    expect(await w.hash()).toBe(hashModel(renderPackage(exported)));
  });

  test('a package row that sets a code is refused before anything is written', async () => {
    const w = await newWs();
    await expect(w.go(withTickets(await w.current(), [{ name: 'one', code: 'ZZZZ0009' }]))).rejects.toMatchObject({ details: { reason: 'row_column_not_config', columns: ['code'] } });
    expect((await stored(w.id, 'tickets', 'name').catch(() => new Map())).size).toBe(0);
  });

  test('a package that marks a code_sequence column required is refused', async () => {
    const w = await newWs();
    const d = withTickets(await w.current(), []);
    (d.tables.tickets!.table.columns.find((c) => c.key === 'code') as { required?: boolean }).required = true;
    await expect(w.go(d)).rejects.toThrow();
  });

  test('a code_sequence column cannot be the row key of a config table', async () => {
    const w = await newWs();
    const d = withTickets(await w.current(), []);
    d.tables.tickets!.table.rowKey = 'code';
    await expect(w.go(d)).rejects.toMatchObject({ details: { reason: 'config_no_row_key', detail: 'row_key_not_plain' } });
  });
});

describe('[platform] config rows: upsert by row key', () => {
  test('rows are added, changed (same row, same id) and removed (archived, never deleted), and the export is the package', async () => {
    const w = await newWs();
    await w.go(reference(await w.current(), { levels: [GOLD, SILVER] }));
    const first = await stored(w.id, 'levels');
    expect(live(first)).toEqual(['gold', 'silver']);
    expect(first.get('gold')!.values).toMatchObject({ label: 'Gold' });
    expect(Number(first.get('gold')!.values.rank)).toBe(1);
    expect(await w.hash()).toBe(hashModel(renderPackage(reference(await w.current(), { levels: [GOLD, SILVER] }))));

    await w.go(reference(await w.current(), { levels: [{ ...GOLD, label: 'Gold plus' }, BRONZE] }));
    const second = await stored(w.id, 'levels');
    expect(second.get('gold')!.id).toBe(first.get('gold')!.id);
    expect(second.get('gold')!.values.label).toBe('Gold plus');
    expect(live(second)).toEqual(['bronze', 'gold']);
    expect(second.get('silver')).toMatchObject({ id: first.get('silver')!.id, archived: true });
    expect((await w.current()).tables.levels!.rows!.rows.map((r) => r.code).sort()).toEqual(['bronze', 'gold']);
  });

  test('a row that comes back under an archived key is restored, not duplicated', async () => {
    const w = await newWs();
    await w.go(reference(await w.current(), { levels: [GOLD, SILVER] }));
    const silver = (await stored(w.id, 'levels')).get('silver')!.id;
    await w.go(reference(await w.current(), { levels: [GOLD] }));
    await w.go(reference(await w.current(), { levels: [GOLD, SILVER] }));
    const after = await stored(w.id, 'levels');
    expect(after.get('silver')).toMatchObject({ id: silver, archived: false });
    expect([...after.keys()].sort()).toEqual(['gold', 'silver']);
  });

  test('archived: true hides the row from new picks (list, export) and the same package converges', async () => {
    const w = await newWs();
    await w.go(reference(await w.current(), { levels: [GOLD, SILVER] }));
    const d = reference(await w.current(), { levels: [GOLD, { ...SILVER, archived: true }] });
    await w.go(d);
    const rows = await stored(w.id, 'levels');
    expect(rows.get('silver')!.archived).toBe(true);
    const list = await as('alice').get(`/v1/tables/${await tableId(w.id, 'levels')}/rows`);
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.body)).not.toContain('Silver');
    expect(JSON.stringify(list.body)).toContain('Gold');
    expect((await w.current()).tables.levels!.rows!.rows.map((r) => r.code)).toEqual(['gold']);
    const before = await w.hash();
    const again = await w.go(d);
    expect(again.result).toBe('applied');
    expect(await w.hash()).toBe(before);
    expect((await stored(w.id, 'levels')).get('gold')!.version).toBe(rows.get('gold')!.version);
  });

  test('applying the same package twice is a no-op: no row is written again', async () => {
    const w = await newWs();
    const pkg = (b: PackageModel) => reference(b, { levels: [GOLD, SILVER], perks: [{ code: 'lounge', name: 'Lounge', level: 'gold' }] });
    await w.go(pkg(await w.current()));
    const a = await stored(w.id, 'levels');
    const ap = await stored(w.id, 'perks');
    await w.go(pkg(await w.current()));
    const b = await stored(w.id, 'levels');
    const bp = await stored(w.id, 'perks');
    expect([...b].map(([k, v]) => [k, v.id, v.version])).toEqual([...a].map(([k, v]) => [k, v.id, v.version]));
    expect([...bp].map(([k, v]) => [k, v.id, v.version])).toEqual([...ap].map(([k, v]) => [k, v.id, v.version]));
  });

  test('a link between config rows names the target by its row key and resolves it in this workspace', async () => {
    const w = await newWs();
    await w.go(reference(await w.current(), { levels: [GOLD], perks: [{ code: 'lounge', name: 'Lounge', level: 'gold' }] }));
    const levels = await stored(w.id, 'levels');
    const perks = await stored(w.id, 'perks');
    expect(perks.get('lounge')!.values.level).toBe(levels.get('gold')!.id);
    expect((await w.current()).tables.perks!.rows!.rows).toEqual([{ code: 'lounge', name: 'Lounge', level: 'gold' }]);
  });
});

describe('[platform] [security] config rows: ids differ per workspace, operational links survive promotion', () => {
  test('the same package in two workspaces gives different row ids; an operational row keeps its link to the config row through a promotion', async () => {
    const a = await newWs();
    const b = await newWs();
    const pkg = (base: PackageModel) => reference(base, { levels: [GOLD, SILVER], perks: [{ code: 'lounge', name: 'Lounge', level: 'silver' }] });
    await a.go(pkg(await a.current()));
    await b.go(pkg(await b.current()));
    const la = await stored(a.id, 'levels');
    const lb = await stored(b.id, 'levels');
    expect(lb.get('gold')!.id).not.toBe(la.get('gold')!.id);
    expect((await stored(b.id, 'perks')).get('lounge')!.values.level).toBe(lb.get('silver')!.id);
    expect((await stored(a.id, 'perks')).get('lounge')!.values.level).toBe(la.get('silver')!.id);

    const accounts = await tableId(b.id, 'accounts');
    const created = await as('alice').post(`/v1/tables/${accounts}/rows`).send({ values: { name: 'Asha', level: lb.get('gold')!.id } });
    expect(created.status).toBe(201);

    const promoted = reference(await b.current(), { levels: [{ ...GOLD, label: 'Gold (new)' }, SILVER, BRONZE], perks: [{ code: 'lounge', name: 'Lounge', level: 'silver' }] });
    await b.go(promoted);
    const after = await stored(b.id, 'levels');
    expect(after.get('gold')!.id).toBe(lb.get('gold')!.id);
    const linked = (await stored(b.id, 'accounts', 'name')).get('Asha')!;
    expect(linked.values.level).toBe(after.get('gold')!.id);
    expect(linked.archived).toBe(false);
  });
});

describe('[platform] [security] config rows: removing a linked row is refused', () => {
  test('an operational row that points at a config row keeps it: the removal is refused (row_in_use) and nothing is written', async () => {
    const w = await newWs();
    await w.go(reference(await w.current(), { levels: [GOLD, SILVER] }));
    const lv = await stored(w.id, 'levels');
    const accounts = await tableId(w.id, 'accounts');
    expect((await as('alice').post(`/v1/tables/${accounts}/rows`).send({ values: { name: 'Asha', level: lv.get('silver')!.id } })).status).toBe(201);
    const before = await w.hash();
    const err = await w.go(reference(await w.current(), { levels: [GOLD] })).then(() => null, (e: unknown) => e);
    expect(err).toMatchObject({ code: 'invalid_definition', details: { reason: 'row_in_use', table: 'levels', rows: 1, links: 1, tables: ['accounts'] } });
    expect(live(await stored(w.id, 'levels'))).toEqual(['gold', 'silver']);
    expect(await w.hash()).toBe(before);
    const err2 = await w.go(reference(await w.current(), { levels: [GOLD, { ...SILVER, archived: true }] })).then(() => null, (e: unknown) => e);
    expect(err2).toMatchObject({ details: { reason: 'row_in_use' } });
  });

  test('a config row that links to the row also keeps it, unless the same package re-points the link', async () => {
    const w = await newWs();
    await w.go(reference(await w.current(), { levels: [GOLD, SILVER], perks: [{ code: 'lounge', name: 'Lounge', level: 'silver' }] }));
    const stuck = await w.go(reference(await w.current(), { levels: [GOLD], perks: [{ code: 'lounge', name: 'Lounge', level: 'silver' }] })).then(() => null, (e: unknown) => e);
    expect(stuck).toBeTruthy();
    expect(live(await stored(w.id, 'levels'))).toEqual(['gold', 'silver']);
    await w.go(reference(await w.current(), { levels: [GOLD], perks: [{ code: 'lounge', name: 'Lounge', level: 'gold' }] }));
    expect(live(await stored(w.id, 'levels'))).toEqual(['gold']);
    const lv = await stored(w.id, 'levels');
    expect((await stored(w.id, 'perks')).get('lounge')!.values.level).toBe(lv.get('gold')!.id);
  });
});

describe('[platform] [security] config rows: the data role of a table', () => {
  test('marking a table that has a masked column as config is refused config_personal_column, and so are restricted and personal columns', async () => {
    const w = await newWs();
    const mk = async (key: string, cols: ReturnType<typeof colReq>[]) => makeTable(w.id, 'alice', key, [colReq('text', { key: 'code', label: 'Code' }), ...cols]);
    const col = async (tbl: string, key: string): Promise<string> => (await adminSql<{ id: string }>(`select id from public.data_columns where table_id = $1 and key = $2`, [tbl, key]))[0]!.id;
    const patch = (tbl: string, body: object) => as('alice').patch(`/v1/tables/${tbl}`).send(body);

    const masked = await mk('masked_t', [colReq('text', { key: 'ssn', label: 'SSN' })]);
    await adminSql(`update public.data_columns set mask = '{"kind":"last","n":4}'::jsonb where table_id = $1 and key = 'ssn'`, [masked.id]);
    const r1 = await patch(masked.id, { dataRole: 'config', rowKeyColumn: await col(masked.id, 'code') });
    expect({ status: r1.status, reason: r1.body.details?.reason }).toEqual({ status: 422, reason: 'config_personal_column' });
    expect(r1.body.details?.columns).toEqual(['ssn']);

    const restricted = await mk('restricted_t', [colReq('text', { key: 'note', label: 'Note' })]);
    await setColumnLevel(w.id, restricted.id, 'note', 'member', 'hidden');
    expect((await patch(restricted.id, { dataRole: 'config', rowKeyColumn: await col(restricted.id, 'code') })).body.details).toMatchObject({ reason: 'config_personal_column', columns: ['note'] });

    const personal = await mk('personal_t', [colReq('email', { key: 'mail', label: 'Mail' })]);
    expect((await patch(personal.id, { dataRole: 'config', rowKeyColumn: await col(personal.id, 'code') })).body.details).toMatchObject({ reason: 'config_personal_column', columns: ['mail'] });

    const files = await mk('files_t', [colReq('file', { key: 'doc', label: 'Doc' })]);
    expect((await patch(files.id, { dataRole: 'config', rowKeyColumn: await col(files.id, 'code') })).body.details).toMatchObject({ reason: 'config_file_column' });

    for (const id of [masked.id, restricted.id, personal.id, files.id]) {
      expect((await adminSql<{ data_role: string }>(`select data_role from public.data_tables where id = $1`, [id]))[0]!.data_role).toBe('operational');
    }
  });

  test('a plain table is marked config with its row key, read back on the table, and made operational again', async () => {
    const w = await newWs();
    const tbl = await makeTable(w.id, 'alice', 'plain_t', [colReq('text', { key: 'code', label: 'Code' }), colReq('text', { key: 'label', label: 'Label' })]);
    const code = (await adminSql<{ id: string }>(`select id from public.data_columns where table_id = $1 and key = 'code'`, [tbl.id]))[0]!.id;
    expect((await as('alice').patch(`/v1/tables/${tbl.id}`).send({ dataRole: 'config' })).body.details?.reason).toBe('config_no_row_key');
    // a row key is a key: unique and required (spec 6), so a column that is neither is refused until it is
    expect((await as('alice').patch(`/v1/tables/${tbl.id}`).send({ dataRole: 'config', rowKeyColumn: code })).body.details?.reason).toBe('config_row_key_not_enforced');
    expect((await as('alice').put(`/v1/columns/${code}/required`).send({ value: true })).status).toBe(200);
    expect((await as('alice').patch(`/v1/tables/${tbl.id}`).send({ dataRole: 'config', rowKeyColumn: code })).body.details?.reason).toBe('config_row_key_not_enforced');
    expect((await as('alice').put(`/v1/columns/${code}/unique`).send({ value: true })).status).toBe(200);
    const on = await as('alice').patch(`/v1/tables/${tbl.id}`).send({ dataRole: 'config', rowKeyColumn: code });
    expect(on.status).toBe(200);
    expect(on.body).toMatchObject({ dataRole: 'config', rowKeyColumnId: code });
    const off = await as('alice').patch(`/v1/tables/${tbl.id}`).send({ dataRole: 'operational', rowKeyColumn: null });
    expect(off.body).toMatchObject({ dataRole: 'operational', rowKeyColumnId: null });
    expect((await as('carol').patch(`/v1/tables/${tbl.id}`).send({ dataRole: 'config', rowKeyColumn: code })).status).toBe(403);
  });

  test('an operational table that holds rows is never flipped (its rows would be exported)', async () => {
    const w = await newWs();
    const tbl = await makeTable(w.id, 'alice', 'filled_t', [colReq('text', { key: 'code', label: 'Code', required: true, unique: true })]);
    expect((await as('alice').post(`/v1/tables/${tbl.id}/rows`).send({ values: { code: CANARY } })).status).toBe(201);
    const code = (await adminSql<{ id: string }>(`select id from public.data_columns where table_id = $1 and key = 'code'`, [tbl.id]))[0]!.id;
    const r = await as('alice').patch(`/v1/tables/${tbl.id}`).send({ dataRole: 'config', rowKeyColumn: code });
    expect(r.body.details).toMatchObject({ reason: 'config_table_has_rows' });
    expect(JSON.stringify(r.body)).not.toContain(CANARY);
  });

  test('a package flips an empty table to config with its rows, and back; rows survive the way back', async () => {
    const w = await newWs();
    const first = reference(await w.current(), { levels: [GOLD] });
    const perks = first.tables.perks as never as { table: { data: string; rowKey?: string; columns: { key: string }[] }; rows?: unknown };
    perks.table.data = 'operational';
    delete perks.table.rowKey;
    delete perks.rows;
    perks.table.columns = perks.table.columns.filter((c) => c.key !== 'level');
    await w.go(first);
    expect((await w.current()).tables.perks!.table.data).toBe('operational');
    const second = clone(first);
    const p2 = second.tables.perks as never as typeof perks;
    p2.table.data = 'config';
    p2.table.rowKey = 'code';
    p2.rows = { rows: [{ code: 'lounge', name: 'Lounge' }] };
    await w.go(second);
    expect((await w.current()).tables.perks!.table.rowKey).toBe('code');
    expect(live(await stored(w.id, 'perks'))).toEqual(['lounge']);
    const third = clone(second);
    const p3 = third.tables.perks as never as typeof perks;
    p3.table.data = 'operational';
    delete p3.table.rowKey;
    delete p3.rows;
    await w.go(third);
    expect((await w.current()).tables.perks!.table.data).toBe('operational');
    expect(live(await stored(w.id, 'perks'))).toEqual(['lounge']);
  });
});

describe('[platform] [security] config rows: failures write nothing', () => {
  test('failure injection after the appliers rolls the rows back with everything else', async () => {
    const w = await newWs();
    const before = await w.hash();
    svc.setTestHook(async (e) => {
      if (e.point === 'after_appliers') throw new Error('injected');
    });
    await expect(w.go(reference(await w.current(), { levels: [GOLD, SILVER] }))).rejects.toBeTruthy();
    svc.setTestHook(null);
    expect(await w.hash()).toBe(before);
    expect(await adminSql(`select 1 from public.data_tables where workspace_id = $1`, [w.id])).toEqual([]);
  });

  test('a failing apply of a populated table (a change, an add and an archive) leaves every row exactly as it was', async () => {
    const w = await newWs();
    await w.go(reference(await w.current(), { levels: [GOLD, SILVER], perks: [{ code: 'lounge', name: 'Lounge', level: 'gold' }] }));
    const snap = async () => JSON.stringify([...(await stored(w.id, 'levels'))].concat([...(await stored(w.id, 'perks'))]).map(([k, v]) => [k, v.id, v.version, v.archived, v.values]));
    const before = await snap();
    const hash = await w.hash();
    svc.setTestHook(async (e) => {
      if (e.point === 'after_appliers') throw new Error('injected');
    });
    await expect(w.go(reference(await w.current(), { levels: [{ ...GOLD, label: 'Gold plus' }, BRONZE], perks: [{ code: 'lounge', name: 'Lounge two', level: 'gold' }] }))).rejects.toBeTruthy();
    svc.setTestHook(null);
    expect(await snap()).toBe(before);
    expect(await w.hash()).toBe(hash);
  });

  test('a forced lock timeout retries the whole apply: one copy of every row, and the same queued jobs as an apply that never retried', async () => {
    const jobs = async (ws: string) => (await adminSql<{ queue: string; k: string | null; n: string }>(`select queue, message ->> 'kind' k, count(*) n from public.queue_outbox where workspace_id = $1 group by 1, 2 order by 1, 2`, [ws])).map((r) => `${r.queue}/${r.k}/${r.n}`);
    const pkg = (b: PackageModel) => reference(b, { levels: [GOLD, SILVER], perks: [{ code: 'lounge', name: 'Lounge', level: 'gold' }] });
    const clean = await newWs();
    await clean.go(pkg(await clean.current()));
    const w = await newWs();
    let attempts = 0;
    svc.setTestHook(async (e) => {
      if (e.point === 'after_appliers' && ++attempts === 1) throw Object.assign(new Error('lock timeout'), { code: '55P03', severity: 'ERROR' });
    });
    const dep = await w.go(pkg(await w.current()));
    expect(dep.result).toBe('applied');
    expect(attempts).toBe(2);
    expect([...(await stored(w.id, 'levels')).keys()].sort()).toEqual(['gold', 'silver']);
    expect([...(await stored(w.id, 'perks')).keys()]).toEqual(['lounge']);
    expect(await jobs(w.id)).toEqual(await jobs(clean.id));
    expect((await jobs(w.id)).filter((j) => j.includes('/row.'))).toEqual([]);
    expect(await adminSql(`select 1 from public.config_deployments where workspace_id = $1 and result = 'applied'`, [w.id])).toHaveLength(1);
  });

  test('the invariants still fire: a row that breaks a required column or a column rule is refused and no row of the package is written', async () => {
    const w = await newWs();
    await w.go(reference(await w.current(), { levels: [GOLD] }));
    const before = await w.hash();
    const versions = [...(await stored(w.id, 'levels'))].map(([k, v]) => [k, v.version]);
    for (const bad of [{ code: 'silver', rank: 2 }, { code: 'silver', label: 'Silver', rank: 0 }]) {
      const err = await w.go(reference(await w.current(), { levels: [{ ...GOLD, label: 'Changed' }, bad, BRONZE] })).then(() => null, (e: unknown) => e);
      expect(err).toMatchObject({ code: 'invalid_definition', details: { table: 'levels' } });
      expect([...(await stored(w.id, 'levels'))].map(([k, v]) => [k, v.version])).toEqual(versions);
      expect(await w.hash()).toBe(before);
    }
  });

  test('a value for a column a config row may not carry, and a link to nothing, are refused with codes only', async () => {
    const w = await newWs();
    const err = await w.go(reference(await w.current(), { levels: [{ ...GOLD, mystery: CANARY }] })).then(() => null, (e: unknown) => e);
    expect(err).toBeTruthy();
    expect(JSON.stringify(err)).not.toContain(CANARY);
    const dangling = reference(await w.current(), { levels: [GOLD], perks: [{ code: 'lounge', name: CANARY, level: 'platinum' }] });
    const e2 = await w.go(dangling).then(() => null, (e: unknown) => e);
    expect(e2).toMatchObject({ details: { reason: 'row_link_unresolved' } });
    expect(JSON.stringify(e2)).not.toContain(CANARY);
    expect(await adminSql(`select 1 from public.data_tables where workspace_id = $1`, [w.id])).toEqual([]);
  });
});

describe('[platform] [security] config rows: nothing of a row value is left anywhere', () => {
  test('canary: failed and good applies leave no row value in the error, the deployment row, the audit trail or the logs', async () => {
    const w = await newWs();
    const logs: string[] = [];
    const spies = (['log', 'warn', 'error', 'debug', 'verbose'] as const).map((m) => jest.spyOn(Logger.prototype, m).mockImplementation((...a: unknown[]) => void logs.push(JSON.stringify(a))));
    try {
      await w.go(reference(await w.current(), { levels: [{ code: 'gold', label: CANARY, rank: 1 }] }));
      const bad = reference(await w.current(), { levels: [{ code: 'gold', label: CANARY, rank: 0 }, { code: CANARY, label: CANARY }] });
      const err = await w.go(bad).then(() => null, (e: unknown) => e);
      expect(err).toBeTruthy();
      expect(JSON.stringify(err)).not.toContain(CANARY);
      const lv = await stored(w.id, 'levels');
      await as('alice').post(`/v1/tables/${await tableId(w.id, 'accounts')}/rows`).send({ values: { name: 'Asha', level: lv.get('gold')!.id } });
      const gone = await w.go(reference(await w.current(), { levels: [] })).then(() => null, (e: unknown) => e);
      expect(JSON.stringify(gone)).not.toContain(CANARY);
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
    expect(JSON.stringify(await deployments(w.id))).not.toContain(CANARY);
    expect(JSON.stringify(await audit(w.id))).not.toContain(CANARY);
    expect(logs.join('\n')).not.toContain(CANARY);
  });
});

describe('[platform] [security] config rows: the tenant wall', () => {
  test('a row key that exists only in another workspace never resolves, and one workspace never writes the rows of the other', async () => {
    const a = await newWs();
    const b = await newWs();
    await a.go(reference(await a.current(), { levels: [GOLD, { code: 'platinum', label: 'Platinum', rank: 9 }] }));
    await b.go(reference(await b.current(), { levels: [GOLD] }));
    const aBefore = [...(await stored(a.id, 'levels'))].map(([k, v]) => [k, v.id, v.version]);
    const err = await b.go(reference(await b.current(), { levels: [GOLD], perks: [{ code: 'vip', name: 'VIP', level: 'platinum' }] })).then(() => null, (e: unknown) => e);
    expect(err).toMatchObject({ details: { reason: 'row_link_unresolved' } });
    expect((await stored(b.id, 'perks')).size).toBe(0);
    await b.go(reference(await b.current(), { levels: [{ ...GOLD, label: 'Gold B' }] }));
    expect([...(await stored(a.id, 'levels'))].map(([k, v]) => [k, v.id, v.version])).toEqual(aBefore);
    expect((await stored(a.id, 'levels')).get('gold')!.values.label).toBe('Gold');
  });
});

describe('[platform] [security] config rows: rights', () => {
  const base0: Record<string, string> = { alice: 'owner', bob: 'admin', carol: 'member' };
  const roleFor = async (w: W, user: SeedUser, perms: string[]): Promise<void> => {
    const ws = w.id;
    const role = `rr${++seq}`;
    await adminSql(`insert into public.workspace_roles (workspace_id, key, name, permissions) values ($1, $2, $2, $3::text[])`, [ws, role, perms]);
    await adminSql(`update public.workspace_members set role_keys = array[$3]::text[] where workspace_id = $1 and user_id = $2`, [ws, SEED.users[user], role]);
    w.roles[user] = [base0[user]!, role];
  };

  test('a person who may apply but not manage tables cannot flip a table to config data; with manage_tables but no row rights the rows are refused', async () => {
    const w = await newWs();
    await roleFor(w, 'carol', ['manage_workspace']);
    const before = await w.hash();
    const err = await w.go(reference(await w.current(), { levels: [GOLD] }), { approvedBy: SEED.users.bob }, 'carol').then(() => null, (e: unknown) => e);
    expect(err).toMatchObject({ code: 'missing_permission', details: { permission: 'manage_tables' } });
    expect(await w.hash()).toBe(before);

    await w.go(reference(await w.current(), {}));
    await roleFor(w, 'carol', ['manage_workspace', 'manage_tables']);
    const denied = await w.go(reference(await w.current(), { levels: [GOLD] }), { approvedBy: SEED.users.bob }, 'carol').then(() => null, (e: unknown) => e);
    expect(denied).toMatchObject({ details: { reason: 'rows_forbidden', table: 'levels' } });
    expect((await stored(w.id, 'levels')).size).toBe(0);

    const lv = await tableId(w.id, 'levels');
    await setGrant(w.id, lv, w.roles.carol![0]!, ['view', 'create', 'edit']);
    const ok = await w.go(reference(await w.current(), { levels: [GOLD, SILVER] }), { approvedBy: SEED.users.bob }, 'carol');
    expect(ok.result).toBe('applied');
    expect(live(await stored(w.id, 'levels'))).toEqual(['gold', 'silver']);
  });

  const mint = async (ws: string): Promise<string> => ((await as('alice').post(`/v1/workspaces/${ws}/api-keys`).send({ name: `k-${++seq}`, scopes: ['config:apply'] })).body as { key: string }).key;
  const viaKey = (ws: string, key: string, model: PackageModel, planHash: string, approvedBy: string = SEED.users.bob) =>
    http().post(`/test-config-rows/ws/${ws}`).set({ authorization: `Bearer ${key}` }).send({ model, opts: { planHash, approvedBy, deployment: { environment: 'local' } } });

  test('an API key is refused what makes a table config data (principal_cannot_grant), and writes rows as its creator once a person has done that', async () => {
    const w = await newWs();
    const key = await mint(w.id);
    const refused = await viaKey(w.id, key, reference(await w.current(), { levels: [GOLD] }), await w.hash());
    expect({ status: refused.status, reason: refused.body?.details?.reason }).toEqual({ status: 403, reason: 'principal_cannot_grant' });
    expect(await adminSql(`select 1 from public.data_tables where workspace_id = $1`, [w.id])).toEqual([]);

    await w.go(reference(await w.current(), {}));
    const res = await viaKey(w.id, key, reference(await w.current(), { levels: [GOLD, SILVER] }), await w.hash());
    expect(res.status).toBe(200);
    expect(live(await stored(w.id, 'levels'))).toEqual(['gold', 'silver']);
  });

  test('an API key writes as its creator: a non-owner creator without the table grant is refused on create, change and archive; with the grant it writes; the owner key is unchanged', async () => {
    const w = await newWs();
    await w.go(reference(await w.current(), { levels: [GOLD, SILVER] }));
    const lv = await tableId(w.id, 'levels');
    await setGrant(w.id, lv, 'admin', ['view']);
    const bobKey = ((await as('bob').post(`/v1/workspaces/${w.id}/api-keys`).send({ name: `k-${++seq}`, scopes: ['config:apply'] })).body as { key: string }).key;
    const attempt = async (levels: Row[]) => {
      const res = await viaKey(w.id, bobKey, reference(await w.current(), { levels }), await w.hash(), SEED.users.alice);
      return { status: res.status, reason: res.body?.details?.reason as string | undefined };
    };
    const before = [...(await stored(w.id, 'levels'))].map(([k, v]) => [k, v.version, v.archived]);
    expect(await attempt([GOLD, SILVER, BRONZE])).toEqual({ status: 403, reason: 'rows_forbidden' });
    expect(await attempt([{ ...GOLD, label: 'Gold plus' }, SILVER])).toEqual({ status: 403, reason: 'rows_forbidden' });
    expect(await attempt([GOLD])).toEqual({ status: 403, reason: 'rows_forbidden' });
    expect([...(await stored(w.id, 'levels'))].map(([k, v]) => [k, v.version, v.archived])).toEqual(before);

    await setGrant(w.id, lv, 'admin', ['view', 'create', 'edit', 'delete']);
    expect((await attempt([GOLD, SILVER, BRONZE])).status).toBe(200);
    expect(live(await stored(w.id, 'levels'))).toEqual(['bronze', 'gold', 'silver']);
    const ownerKey = await mint(w.id);
    const owner = await viaKey(w.id, ownerKey, reference(await w.current(), { levels: [GOLD] }), await w.hash());
    expect(owner.status).toBe(200);
    expect(live(await stored(w.id, 'levels'))).toEqual(['gold']);
  });

  test('a key whose creator is no longer a member writes nothing (fail closed: no person)', async () => {
    const w = await newWs();
    await w.go(reference(await w.current(), { levels: [GOLD] }));
    const bobKey = ((await as('bob').post(`/v1/workspaces/${w.id}/api-keys`).send({ name: `k-${++seq}`, scopes: ['config:apply'] })).body as { key: string }).key;
    await adminSql(`update public.workspace_members set status = 'suspended' where workspace_id = $1 and user_id = $2`, [w.id, SEED.users.bob]);
    const res = await viaKey(w.id, bobKey, reference(await w.current(), { levels: [GOLD, SILVER] }), await w.hash(), SEED.users.alice);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(live(await stored(w.id, 'levels'))).toEqual(['gold']);
  });
});

const colId = async (tbl: string, key: string): Promise<string> => (await adminSql<{ id: string }>(`select id from public.data_columns where table_id = $1 and key = $2 and deleted_at is null`, [tbl, key]))[0]!.id;

describe('[platform] [security] config rows: a config table keeps the config column rules after it is marked', () => {
  test('a column added later (link to an operational table, personal, file) and a mask or restricted level are refused on a config table, and accepted on an operational one', async () => {
    const w = await newWs();
    await w.go(reference(await w.current(), { levels: [GOLD] }));
    const perks = await tableId(w.id, 'perks');
    const accounts = await tableId(w.id, 'accounts');
    const levels = await tableId(w.id, 'levels');
    const reason = (r: { body: { details?: { reason?: string } } }) => r.body.details?.reason;
    const add = (tbl: string, body: object) => as('alice').post(`/v1/tables/${tbl}/columns`).send(body);

    expect(reason(await add(perks, colReq('link', { key: 'acct', label: 'Acct', linkTableId: accounts })))).toBe('config_links_operational');
    expect(reason(await add(perks, colReq('email', { key: 'mail', label: 'Mail' })))).toBe('config_personal_column');
    expect(reason(await add(perks, colReq('file', { key: 'doc', label: 'Doc' })))).toBe('config_file_column');
    expect((await add(perks, colReq('link', { key: 'lvl2', label: 'Level two', linkTableId: levels }))).status).toBe(201);
    const names = (await adminSql<{ key: string }>(`select key from public.data_columns where table_id = $1 and deleted_at is null`, [perks])).map((r) => r.key);
    expect(names).not.toEqual(expect.arrayContaining(['acct']));
    expect(names).not.toEqual(expect.arrayContaining(['mail']));

    const name = await colId(perks, 'name');
    expect(reason(await as('alice').patch(`/v1/columns/${name}`).send({ mask: { kind: 'last', n: 4 } }))).toBe('config_personal_column');
    expect(reason(await as('alice').put(`/v1/tables/${perks}/column-access`).send([{ columnId: name, roleKey: 'member', level: 'hidden' }]))).toBe('config_personal_column');
    expect(reason(await as('alice').put(`/v1/tables/${perks}/column-access`).send([{ columnId: name, roleKey: 'member', level: 'masked' }]))).toBe('config_personal_column');
    expect((await as('alice').put(`/v1/tables/${perks}/column-access`).send([{ columnId: name, roleKey: 'member', level: 'read' }])).status).toBe(200);

    // the same changes on an operational table are the ordinary ones
    expect((await add(accounts, colReq('email', { key: 'mail', label: 'Mail' }))).status).toBe(201);
    expect((await add(accounts, colReq('link', { key: 'lvl3', label: 'Level three', linkTableId: levels }))).status).toBe(201);
    expect((await as('alice').put(`/v1/tables/${accounts}/column-access`).send([{ columnId: await colId(accounts, 'name'), roleKey: 'member', level: 'hidden' }])).status).toBe(200);
  });

  test('a package that adds such a column to a config table is refused with nothing written', async () => {
    const w = await newWs();
    await w.go(reference(await w.current(), { levels: [GOLD] }));
    const d = reference(await w.current(), { levels: [GOLD] });
    (d.tables.perks!.table.columns as unknown[]).push({ key: 'acct', label: 'Acct', type: 'link', position: 8, link: { table: 'accounts', onDelete: 'set_null' } });
    const before = await w.hash();
    const err = await w.go(d).then(() => null, (e: unknown) => e);
    expect(err).toBeTruthy();
    expect(await w.hash()).toBe(before);
    expect(await adminSql(`select 1 from public.data_columns where table_id = $1 and key = 'acct' and deleted_at is null`, [await tableId(w.id, 'perks')])).toEqual([]);
  });

  test('one apply may add a link column to a config table and make the table it links to config data (the final roles decide)', async () => {
    const w = await newWs();
    const first = reference(await w.current(), {});
    const lv = first.tables.levels as never as { table: { data: string; rowKey?: string }; rows?: unknown };
    lv.table.data = 'operational';
    delete lv.table.rowKey;
    delete lv.rows;
    const pk = first.tables.perks as never as { table: { columns: { key: string }[] } };
    pk.table.columns = pk.table.columns.filter((c) => c.key !== 'level');
    await w.go(first);
    await w.go(reference(await w.current(), { levels: [GOLD], perks: [{ code: 'lounge', name: 'Lounge', level: 'gold' }] }));
    expect((await stored(w.id, 'perks')).get('lounge')!.values.level).toBeTruthy();
  });

  test('an old link column to an operational table (made before the rules) is left alone by a row apply, never erased', async () => {
    const w = await newWs();
    await w.go(reference(await w.current(), { levels: [GOLD], perks: [{ code: 'lounge', name: 'Lounge' }] }));
    const levels = await tableId(w.id, 'levels');
    const perks = await tableId(w.id, 'perks');
    // a table state from before the rules above: perks (config) links to levels, which is then operational (set by hand, as an older release allowed)
    const lvRow = (await stored(w.id, 'levels')).get('gold')!.id;
    const set = await as('alice').patch(`/v1/tables/${perks}/rows/${(await stored(w.id, 'perks')).get('lounge')!.id}`).send({ values: { level: lvRow }, expectedVersion: (await stored(w.id, 'perks')).get('lounge')!.version });
    expect(set.status).toBe(200);
    await adminSql(`update public.data_tables set data_role = 'operational', row_key_column_id = null where id = $1`, [levels]);
    const model = await w.current();
    expect(model.tables.perks!.rows!.rows).toEqual([{ code: 'lounge', name: 'Lounge' }]); // the export leaves the link out
    (model.tables.perks!.rows as { rows: Row[] }).rows = [{ code: 'lounge', name: 'Lounge two' }];
    await w.go(model);
    const after = (await stored(w.id, 'perks')).get('lounge')!;
    expect(after.values.name).toBe('Lounge two');
    expect(after.values.level).toBe(lvRow);
    expect(perks).toBeTruthy();
  });
});

describe('[platform] [security] config rows: the row key is a key', () => {
  test('after the flip a duplicate, a blank or an edited row key is refused (the UI path), and a package with a duplicate key says row_key_duplicate', async () => {
    const w = await newWs();
    await w.go(reference(await w.current(), { levels: [GOLD] }));
    const levels = await tableId(w.id, 'levels');
    const post = (values: object) => as('alice').post(`/v1/tables/${levels}/rows`).send({ values });
    const ok = await post({ code: 'silver', label: 'Silver' });
    expect(ok.status).toBe(201);
    const dup = await post({ code: 'silver', label: 'Again' });
    expect(dup.status).toBeGreaterThanOrEqual(400);
    expect((await stored(w.id, 'levels')).size).toBe(2);
    const blank = await post({ code: '', label: 'Nameless' });
    expect(blank.status).toBeGreaterThanOrEqual(400);
    expect((await stored(w.id, 'levels')).size).toBe(2);
    const edited = await as('alice').patch(`/v1/tables/${levels}/rows/${ok.body.id}`).send({ values: { code: 'platinum' }, expectedVersion: ok.body.version });
    expect({ status: edited.status, code: edited.body.details?.errors?.code }).toEqual({ status: 422, code: 'row_key_immutable' });
    expect((await as('alice').patch(`/v1/tables/${levels}/rows/${ok.body.id}`).send({ values: { label: 'Silver two' }, expectedVersion: ok.body.version })).status).toBe(200);
    expect((await stored(w.id, 'levels')).get('silver')!.values.label).toBe('Silver two');

    const d = reference(await w.current(), { levels: [GOLD, { code: 'gold', label: CANARY }] });
    const err = await w.go(d).then(() => null, (e: unknown) => e);
    expect(err).toMatchObject({ code: 'invalid_definition', details: { reason: 'row_key_duplicate', table: 'levels' } });
    expect(JSON.stringify(err)).not.toContain(CANARY);
  });

  test('the key column cannot lose required or unique while the table is config data', async () => {
    const w = await newWs();
    await w.go(reference(await w.current(), { levels: [GOLD] }));
    const code = await colId(await tableId(w.id, 'levels'), 'code');
    for (const what of ['required', 'unique']) {
      const r = await as('alice').put(`/v1/columns/${code}/${what}`).send({ value: false });
      expect({ status: r.status, reason: r.body.details?.reason }).toEqual({ status: 422, reason: 'config_row_key_enforced' });
    }
  });

  test('a config table holds at most 5,000 rows: the UI create and an apply that would add one more are refused', async () => {
    const w = await newWs();
    await w.go(reference(await w.current(), { levels: [GOLD] }));
    const id = await tableId(w.id, 'levels');
    const { rel, cols } = await physical(id);
    await adminSql(
      `insert into ${rel} (id, ${cols.get('code')}, ${cols.get('label')}, created_by) select gen_random_uuid(), 'k' || g, 'L', $1::uuid from generate_series(1, 4998) g`,
      [SEED.users.alice],
    );
    expect((await as('alice').post(`/v1/tables/${id}/rows`).send({ values: { code: 'last', label: 'Last' } })).status).toBe(201);
    const over = await as('alice').post(`/v1/tables/${id}/rows`).send({ values: { code: 'over', label: 'Over' } });
    expect({ status: over.status, reason: over.body.details?.reason }).toEqual({ status: 422, reason: 'config_row_limit' });
    const model = await w.current();
    (model.tables.levels!.rows as { rows: Row[] }).rows = [];
    // 5000 live rows in the workspace, the package lists one new row on top of them (the file would carry 5001)
    const big = clone(model);
    (big.tables.levels!.rows as { rows: Row[] }).rows = Array.from({ length: 5001 }, (_, i) => ({ code: `n${i}`, label: 'N' }));
    const err = await w.go(big).then(() => null, (e: unknown) => e);
    expect(err).toMatchObject({ details: { reason: 'config_row_limit', table: 'levels' } });
  });
});

describe('[platform] [security] config rows: removing a parent and its children in one apply', () => {
  test('a perk and the level it links to leave in the same apply without a false row_in_use', async () => {
    const w = await newWs();
    await w.go(reference(await w.current(), { levels: [GOLD, SILVER], perks: [{ code: 'lounge', name: 'Lounge', level: 'silver' }] }));
    await w.go(reference(await w.current(), { levels: [GOLD], perks: [] }));
    const lv = await stored(w.id, 'levels');
    expect(live(lv)).toEqual(['gold']);
    expect(live(await stored(w.id, 'perks'))).toEqual([]);
  });

  test('rows of one table that link to each other (a self link) leave together; a live row outside the removal still blocks it', async () => {
    const w = await newWs();
    const tiers = (b: PackageModel, rows: Row[]): PackageModel => {
      const d = reference(b, { levels: [GOLD] });
      d.tables.tiers = {
        table: {
          key: 'tiers', module: 'ref', name: 'Tiers', singularName: 'Tier', position: 3, recordPrefix: 'TIR', titleColumn: 'code', data: 'config', rowKey: 'code',
          columns: [
            { key: 'code', label: 'Code', type: 'text', position: 5, required: true, unique: true },
            { key: 'parent', label: 'Parent', type: 'link', position: 6, link: { table: 'tiers', onDelete: 'restrict' } },
          ],
        },
        access: { grants: [], columns: [] },
        views: {},
        rows: { rows },
      } as never;
      return d;
    };
    await w.go(tiers(await w.current(), [{ code: 'root' }, { code: 'mid', parent: 'root' }, { code: 'leaf', parent: 'mid' }]));
    expect(live(await stored(w.id, 'tiers'))).toEqual(['leaf', 'mid', 'root']);
    const stuck = await w.go(tiers(await w.current(), [{ code: 'leaf', parent: 'mid' }])).then(() => null, (e: unknown) => e);
    expect(stuck).toMatchObject({ details: { reason: 'row_in_use' } });
    expect(live(await stored(w.id, 'tiers'))).toEqual(['leaf', 'mid', 'root']);
    await w.go(tiers(await w.current(), []));
    expect(live(await stored(w.id, 'tiers'))).toEqual([]);
  });
});

describe('[platform] [security] config rows: the apply record, errors that are not oracles, and no business events', () => {
  test('rows are an applied object: a hash per config table with rows, changed by a row change, gone when the table is not config any more', async () => {
    const w = await newWs();
    const recorded = async () => new Map((await adminSql<{ object_id: string; hash: string }>(`select object_id, hash from public.config_applied_objects where workspace_id = $1 and object_id like 'rows:%'`, [w.id])).map((r) => [r.object_id, r.hash]));
    await w.go(reference(await w.current(), { levels: [GOLD, SILVER], perks: [{ code: 'lounge', name: 'Lounge', level: 'gold' }] }));
    const a = await recorded();
    expect([...a.keys()].sort()).toEqual(['rows:levels', 'rows:perks']);
    await w.go(reference(await w.current(), { levels: [GOLD, { ...SILVER, label: 'Silver two' }], perks: [{ code: 'lounge', name: 'Lounge', level: 'gold' }] }));
    const b = await recorded();
    expect(b.get('rows:levels')).not.toBe(a.get('rows:levels'));
    expect(b.get('rows:perks')).toBe(a.get('rows:perks'));
    const off = reference(await w.current(), { levels: [GOLD] });
    const p = off.tables.perks as never as { table: { data: string; rowKey?: string; columns: { key: string }[] }; rows?: unknown };
    p.table.data = 'operational';
    delete p.table.rowKey;
    delete p.rows;
    p.table.columns = p.table.columns.filter((c) => c.key !== 'level');
    await w.go(off);
    expect([...(await recorded()).keys()]).toEqual(['rows:levels']);
  });

  test('a row outside the person\'s delete scope is refused rows_forbidden, not a code that says the row exists', async () => {
    const w = await newWs();
    await w.go(reference(await w.current(), { levels: [GOLD, SILVER] }));
    await setGrant(w.id, await tableId(w.id, 'levels'), 'admin', ['view', 'create', 'edit', 'delete'], { delete: { '==': [1, 2] } });
    const err = await w.go(reference(await w.current(), { levels: [GOLD] }), { approvedBy: SEED.users.alice }, 'bob').then(() => null, (e: unknown) => e);
    expect(err).toMatchObject({ code: 'forbidden', details: { reason: 'rows_forbidden', table: 'levels' } });
    expect(live(await stored(w.id, 'levels'))).toEqual(['gold', 'silver']);
  });

  test('rows written by a config apply publish no row event (a workflow bound to the table does not start during a promotion), while a UI write still does', async () => {
    const w = await newWs();
    const events = async () => (await adminSql<{ k: string | null }>(`select message ->> 'kind' k from public.queue_outbox where workspace_id = $1`, [w.id])).map((r) => r.k).filter((k) => k?.startsWith('row.'));
    await w.go(reference(await w.current(), { levels: [GOLD, SILVER], perks: [{ code: 'lounge', name: 'Lounge', level: 'gold' }] }));
    await w.go(reference(await w.current(), { levels: [{ ...GOLD, label: 'Gold plus' }, BRONZE], perks: [] }));
    expect(await events()).toEqual([]);
    expect((await as('alice').post(`/v1/tables/${await tableId(w.id, 'levels')}/rows`).send({ values: { code: 'ui', label: 'Made in the UI' } })).status).toBe(201);
    expect(await events()).toEqual(['row.created']);
  });
});


describe('[platform] [security] config rows: review fixes (status columns, changed columns only, silent archive, limit, no rows file)', () => {
  /** An operational table with a status column made by a workflow binding, then flipped to config data through the API. */
  async function statusTable(ws: string): Promise<string> {
    const tbl = await makeTable(ws, 'alice', 'stat_t', [colReq('text', { key: 'code', label: 'Code', required: true, unique: true }), colReq('text', { key: 'label', label: 'Label' })]);
    await makeWorkflow(ws, 'alice', {
      key: 'stat_flow',
      states: [{ key: 'start', name: 'Start', kind: 'initial' }, { key: 'done', name: 'Done', kind: 'final' }],
      transitions: [{ key: 'finish', name: 'Finish', fromStateKey: 'start', toStateKey: 'done' }],
      binding: { tableId: tbl.id, statusColumn: { key: 'stage', label: 'Stage' } },
    });
    const code = (await adminSql<{ id: string }>(`select id from public.data_columns where table_id = $1 and key = 'code'`, [tbl.id]))[0]!.id;
    const flip = await as('alice').patch(`/v1/tables/${tbl.id}`).send({ dataRole: 'config', rowKeyColumn: code });
    expect(flip.status).toBe(200);
    return tbl.id;
  }
  const withRows = (m: PackageModel, rows: Row[]): PackageModel => {
    const d = clone(m);
    (d.tables.stat_t as never as { rows: { rows: Row[] } }).rows = { rows };
    return d;
  };

  test('a config table with a status column: rows are added and changed, applying again is a no-op, and the export round-trips (the status column is left out of the rows)', async () => {
    const w = await newWs();
    const id = await statusTable(w.id);
    expect((await w.current()).tables.stat_t!.table.columns.some((c) => c.type === 'status')).toBe(true);
    await w.go(withRows(await w.current(), [{ code: 'a', label: 'A' }]));
    await w.go(withRows(await w.current(), [{ code: 'a', label: 'A two' }, { code: 'b', label: 'B' }]));
    const rows = await stored(w.id, 'stat_t');
    expect(live(rows)).toEqual(['a', 'b']);
    expect(rows.get('a')!.values.label).toBe('A two');
    const exported = await w.current();
    expect(exported.tables.stat_t!.rows!.rows).toEqual([{ code: 'a', label: 'A two' }, { code: 'b', label: 'B' }]);
    const before = [...rows].map(([k, v]) => [k, v.id, v.version]);
    const hash = await w.hash();
    await w.go(clone(exported));
    expect([...(await stored(w.id, 'stat_t'))].map(([k, v]) => [k, v.id, v.version])).toEqual(before);
    expect(await w.hash()).toBe(hash);
    // a status value in a row is not a config value: refused with the column named, never written
    const bad = await w.go(withRows(await w.current(), [{ code: 'a', label: 'A two', stage: 'done' }])).then(() => null, (e: unknown) => e);
    expect(bad).toMatchObject({ details: { reason: 'row_column_not_config', columns: ['stage'] } });
    expect(id).toBeTruthy();
  });

  test('only the key and the columns that changed are written: a read-only column the package leaves as it is does not refuse the row', async () => {
    const w = await newWs();
    await w.go(reference(await w.current(), { levels: [GOLD, SILVER] }));
    const lv = await tableId(w.id, 'levels');
    await setGrant(w.id, lv, 'admin', ['view', 'create', 'edit', 'delete']);
    await setColumnLevel(w.id, lv, 'label', 'admin', 'read');
    const base = await w.current();
    const rankOnly = reference(base, { levels: [{ ...GOLD, rank: 9 }, SILVER] });
    expect((await w.go(rankOnly, { approvedBy: SEED.users.alice }, 'bob')).result).toBe('applied');
    const rows = await stored(w.id, 'levels');
    expect(Number(rows.get('gold')!.values.rank)).toBe(9);
    expect(rows.get('gold')!.values.label).toBe('Gold');
    const labelChange = await w.go(reference(await w.current(), { levels: [{ ...GOLD, rank: 9, label: 'Gold plus' }, SILVER] }), { approvedBy: SEED.users.alice }, 'bob').then(() => null, (e: unknown) => e);
    expect(labelChange).toBeTruthy();
    expect((await stored(w.id, 'levels')).get('gold')!.values.label).toBe('Gold');
  });

  test('archive and restore through an apply publish no row event', async () => {
    const w = await newWs();
    const events = async () => (await adminSql<{ k: string | null }>(`select message ->> 'kind' k from public.queue_outbox where workspace_id = $1`, [w.id])).map((r) => r.k).filter((k) => k?.startsWith('row.'));
    await w.go(reference(await w.current(), { levels: [GOLD, SILVER] }));
    await w.go(reference(await w.current(), { levels: [GOLD] }));
    expect((await stored(w.id, 'levels')).get('silver')!.archived).toBe(true);
    await w.go(reference(await w.current(), { levels: [GOLD, SILVER] }));
    expect((await stored(w.id, 'levels')).get('silver')!.archived).toBe(false);
    expect(await events()).toEqual([]);
  });

  test('a package with no rows file for a table that stays config archives every row of it (pinned; a removed rows file used to be skipped), together with a rows change of another table', async () => {
    const w = await newWs();
    await w.go(reference(await w.current(), { levels: [GOLD, SILVER], perks: [{ code: 'lounge', name: 'Lounge' }] }));
    const d = reference(await w.current(), { levels: [GOLD, SILVER], perks: [{ code: 'lounge', name: 'Lounge two' }] });
    delete (d.tables.levels as { rows?: unknown }).rows;
    await w.go(d);
    const rows = await stored(w.id, 'levels');
    expect(live(rows)).toEqual([]);
    expect(rows.get('gold')!.archived && rows.get('silver')!.archived).toBe(true);
    expect((await stored(w.id, 'perks')).get('lounge')!.values.name).toBe('Lounge two');
  });

  test('at the 5,000-row limit a key swap is applied (the row it archives is not counted), and a package that is truly over says config_row_limit', async () => {
    const w = await newWs();
    await w.go(reference(await w.current(), { levels: [GOLD] }));
    const id = await tableId(w.id, 'levels');
    const { rel, cols } = await physical(id);
    await adminSql(`insert into ${rel} (id, ${cols.get('code')}, ${cols.get('label')}, created_by) select gen_random_uuid(), 'k' || g, 'L', $1::uuid from generate_series(1, 4999) g`, [SEED.users.alice]);
    const full = (await w.current()).tables.levels!.rows!.rows as Row[];
    expect(full).toHaveLength(5000);
    const swapped = reference(await w.current(), { levels: [...full.filter((r) => r.code !== 'k1'), { code: 'swapped', label: 'S' }] });
    expect((await w.go(swapped)).result).toBe('applied');
    const rows = await stored(w.id, 'levels');
    expect(live(rows)).toHaveLength(5000);
    expect(rows.get('k1')!.archived).toBe(true);
    expect(rows.get('swapped')!.archived).toBe(false);
    const over = reference(await w.current(), { levels: [...((await w.current()).tables.levels!.rows!.rows as Row[]), { code: 'one_more', label: 'M' }] });
    const err = await w.go(over).then(() => null, (e: unknown) => e);
    expect(err).toMatchObject({ details: { reason: 'config_row_limit', table: 'levels' } });
    expect(live(await stored(w.id, 'levels'))).toHaveLength(5000);
  });
});
