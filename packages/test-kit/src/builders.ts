import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { KitClient } from './client.ts';
import { parseFixtureFile, splitLink } from './fixture-files.ts';
import { KitAssertionError } from './redact.ts';
import { readRun, writeRun } from './registry.ts';

export interface RowRef {
  table: string;
  key: string | null;
  id: string;
}

export interface KitContext {
  /** The run's test-key client (rows:read, rows:write). */
  client: KitClient;
  workspaceId: string;
  /** Where `run.json` lives; row ids are recorded there when it exists. */
  outDir?: string;
  /** The session client of the run's test user holding `role` (set up by `testUsers`). */
  sessionFor?: (role: string) => Promise<KitClient | undefined>;
  /** Row ids of earlier fixtures (`table/key` to id), as `run.json` holds them: a worker starts with these. */
  rows?: Record<string, string>;
}

let ctx: KitContext | null = null;
let tableIds: Promise<Map<string, string>> | null = null;
const rowIds = new Map<string, string>();

export function configureKit(c: KitContext): void {
  ctx = c;
  tableIds = null;
  rowIds.clear();
  for (const [k, v] of Object.entries(c.rows ?? {})) rowIds.set(k, v);
}
export function resetKit(): void {
  ctx = null;
  tableIds = null;
  rowIds.clear();
}
function need(): KitContext {
  if (!ctx) throw new KitAssertionError('wb_failed', { step: 'kit_not_configured' });
  return ctx;
}

function listTables(c: KitContext): Promise<Map<string, string>> {
  const p = c.client
    .get<{ tables?: { id: string; key: string }[] }[]>(`/v1/workspaces/${encodeURIComponent(c.workspaceId)}/modules`)
    .then((modules) => new Map((Array.isArray(modules) ? modules : []).flatMap((m) => (m.tables ?? []).map((t) => [t.key, t.id] as const))));
  p.catch(() => {
    if (tableIds === p) tableIds = null;
  });
  return p;
}

export async function tableIdOf(table: string): Promise<string> {
  return tableId(table);
}

async function tableId(table: string): Promise<string> {
  const c = need();
  tableIds ??= listTables(c);
  let id = (await tableIds).get(table);
  if (!id) {
    // a table created after the first listing: look once more
    tableIds = listTables(c);
    id = (await tableIds).get(table);
  }
  if (!id) throw new KitAssertionError('unknown_row', { table, reason: 'unknown_table' });
  return id;
}

/** Posts one row through the public API. A `key` makes it findable by `linkTo`. */
export async function createRow(table: string, values: Record<string, unknown>, opts: { key?: string } = {}): Promise<RowRef> {
  const c = need();
  const created = await c.client.post<{ id: string } | undefined>(`/v1/tables/${encodeURIComponent(await tableId(table))}/rows`, { values });
  if (typeof created?.id !== 'string') throw new KitAssertionError('http_error', { status: 0, code: 'no_row_id', path: 'rows' });
  const key = opts.key ?? null;
  if (key !== null) {
    rowIds.set(`${table}/${key}`, created.id);
    // Read-modify-write without a lock: rows are for lookup, teardown never relies on them. No registry file: ids stay in memory.
    if (c.outDir && existsSync(join(c.outDir, 'run.json'))) {
      const run = readRun(c.outDir);
      run.rows[`${table}/${key}`] = created.id;
      writeRun(c.outDir, run);
    }
  }
  return { table, key, id: created.id };
}

/** The row id a link column takes, from the rows this run created (no request). */
export async function linkTo(table: string, rowKey: string): Promise<string> {
  const id = rowIds.get(`${table}/${rowKey}`);
  if (!id) throw new KitAssertionError('unknown_row', { row: `${table}/${rowKey}` });
  return id;
}

/** `{ $user: <role> }` in a fixture: the id of the run's test user holding that role (a member or assignee column). */
function userIdOf(role: string): string {
  const outDir = need().outDir;
  const user = outDir ? readRun(outDir).users.find((u) => u.role === role) : undefined;
  if (!user) throw new KitAssertionError('unknown_role', { role });
  return user.userId;
}

/** Loads `<dir>/<nn>-<table>.yaml|csv` in file-name order. Returns counts only. */
export async function loadFixtures(dir: string): Promise<{ tables: number; rows: number; byTable: Record<string, number> }> {
  const files = readdirSync(dir)
    .filter((f) => /\.(yaml|yml|csv)$/.test(f) && /^\d+-/.test(f))
    .sort((a, b) => parseInt(a, 10) - parseInt(b, 10) || (a < b ? -1 : a > b ? 1 : 0));
  const byTable: Record<string, number> = {};
  let rows = 0;
  for (const f of files) {
    const fx = parseFixtureFile(f, readFileSync(join(dir, f), 'utf8'));
    for (const r of fx.rows) {
      if (rowIds.has(`${fx.table}/${r.key}`)) throw new KitAssertionError('field_mismatch', { table: fx.table, row: r.key, reason: 'duplicate_key' });
      const values: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(r.values)) {
        values[k] =
          typeof v === 'object' && v !== null && typeof (v as { $link?: unknown }).$link === 'string'
            ? await linkTo(...splitLink((v as { $link: string }).$link))
            : typeof v === 'object' && v !== null && typeof (v as { $user?: unknown }).$user === 'string'
              ? userIdOf((v as { $user: string }).$user)
              : v;
      }
      await createRow(fx.table, values, { key: r.key });
      rows++;
      byTable[fx.table] = (byTable[fx.table] ?? 0) + 1;
    }
  }
  return { tables: Object.keys(byTable).length, rows, byTable };
}

export async function kitApi(): Promise<KitClient> {
  return need().client;
}

export async function apiAs(role: string): Promise<KitClient> {
  const client = await need().sessionFor?.(role);
  if (!client) throw new KitAssertionError('unknown_role', { role });
  return client;
}
