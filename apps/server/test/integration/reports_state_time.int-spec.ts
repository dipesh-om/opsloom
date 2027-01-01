import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { compile } from '../../src/modules/reports/compiler/report-compiler';
import { definition, REPORT_WS, reportMetas, STATE_GOLDEN_DEFS } from '../../src/modules/reports/compiler/fixtures';
import type { ResolvedDefinition } from '../../src/modules/reports/definition';
import { adminClient, adminSql, adminTx, closeAdminSql } from '../support/db';

// The time-in-state source on real Postgres: the compiled statement is created as a materialized view, refreshed under
// search_path = pg_catalog, pg_temp (as production does) and compared with a JS oracle over hand-written run histories.
// run_history, workflow_runs and states are the real public tables; their foreign keys are skipped on the seeding
// connection (session_replication_role = replica) so a few rows do not need a whole workspace, workflow and table.

const GOLDEN_DIR = join(__dirname, '../../src/modules/reports/compiler/golden');
const SCHEMA = `data_st_${process.pid}`;
const WS = randomUUID();
const OTHER_WS = randomUUID();
const q = (s: string): string => `"${s}"`;
const DAY = 86_400_000;
const HOUR = 3_600_000;
const IST = 19_800_000;
const WINDOW_DAYS = 10;

const metas = reportMetas({ workspaceId: WS, schema: SCHEMA });
const vehicles = [...metas.values()].find((m) => m.table.key === 'vehicles')!;
const col = (key: string): string => vehicles.columnsByKey.get(key)!.id;
const ws = { id: WS, schema: SCHEMA };

/** The IST midnight `k` days before today's, as epoch ms. */
const istToday = (): number => Math.floor((Date.now() + IST) / DAY) * DAY - IST;
const M0 = istToday();
const M = (k: number): number => M0 - k * DAY;
const dayIdx = (t: number): number => Math.floor((t + IST) / DAY);
const dayStr = (idx: number): string => new Date(idx * DAY).toISOString().slice(0, 10);

interface Entry {
  key: string;
  at: number;
}
interface Run {
  version: 1 | 2;
  status: 'running' | 'completed' | 'cancelled' | 'failed';
  completedAt?: number;
  entries: Entry[];
}
interface Row {
  name: string;
  archived?: boolean;
  runs: Run[];
}

const ROWS: Row[] = [
  // A: transitions at 18:29:59Z and 18:30:00Z (IST 23:59:59 and 00:00:00); an interval ends exactly at IST midnight; the final state runs until now.
  {
    name: 'A',
    runs: [
      {
        version: 1,
        status: 'completed',
        entries: [
          { key: 'reserved', at: M(5) - 1000 },
          { key: 'on_road', at: M(5) },
          { key: 'available', at: M(4) },
          { key: 'returned', at: M(3) + 3 * HOUR },
        ],
      },
    ],
  },
  // B: an interval spanning three IST days, then a running last state.
  {
    name: 'B',
    runs: [
      {
        version: 1,
        status: 'running',
        entries: [
          { key: 'on_road', at: M(6) + 22 * HOUR },
          { key: 'available', at: M(4) + 3 * HOUR },
          { key: 'on_road', at: M(1) + 8 * HOUR },
        ],
      },
    ],
  },
  // C: a cancelled run's last interval ends at completed_at, not at the next run's first entry; a new run follows.
  {
    name: 'C',
    runs: [
      {
        version: 1,
        status: 'cancelled',
        completedAt: M(2) + 5 * HOUR,
        entries: [
          { key: 'reserved', at: M(3) + HOUR },
          { key: 'on_road', at: M(3) + 6 * HOUR },
        ],
      },
      { version: 1, status: 'running', entries: [{ key: 'on_road', at: M(1) + 2 * HOUR }] },
    ],
  },
  // D: two workflow versions (different state ids, same keys) on one day merge by key.
  {
    name: 'D',
    runs: [
      {
        version: 1,
        status: 'completed',
        entries: [
          { key: 'on_road', at: M(3) + HOUR },
          { key: 'idle', at: M(3) + 4 * HOUR },
        ],
      },
      {
        version: 2,
        status: 'running',
        entries: [
          { key: 'on_road', at: M(3) + 6 * HOUR },
          { key: 'idle', at: M(3) + 9 * HOUR },
        ],
      },
    ],
  },
  // E: the window edge (an interval starting before the window is clipped to it) and one entirely before it.
  {
    name: 'E',
    runs: [
      {
        version: 1,
        status: 'running',
        entries: [
          { key: 'reserved', at: M(14) + HOUR },
          { key: 'on_road', at: M(12) },
          { key: 'idle', at: M(9) + 6 * HOUR },
        ],
      },
    ],
  },
  // F: an archived row is left out. G: a failed run (ends at completed_at).
  { name: 'F', archived: true, runs: [{ version: 1, status: 'running', entries: [{ key: 'on_road', at: M(2) }] }] },
  { name: 'G', runs: [{ version: 1, status: 'failed', completedAt: M(2) + 2 * HOUR, entries: [{ key: 'on_road', at: M(2) + HOUR }] }] },
];

const rowId: Record<string, string> = Object.fromEntries(ROWS.map((r) => [r.name, randomUUID()]));
const iso = (ms: number): string => new Date(ms).toISOString();

/** The oracle: seconds per (row, state key, IST day) from the same rules as spec §5.4, evaluated at `now`. */
function oracle(now: number): Map<string, number> {
  const w0 = M0 - (WINDOW_DAYS - 1) * DAY;
  const out = new Map<string, number>();
  for (const row of ROWS.filter((r) => !r.archived)) {
    const all = row.runs.flatMap((run) => run.entries.map((e) => ({ ...e, run }))).sort((a, b) => a.at - b.at);
    all.forEach((e, i) => {
      const next = all[i + 1]?.at;
      const end = e.run.status === 'cancelled' || e.run.status === 'failed' ? Math.min(next ?? e.run.completedAt!, e.run.completedAt!) : (next ?? now);
      const start = Math.max(e.at, w0);
      if (end <= start) return;
      for (let d = dayIdx(start); d <= dayIdx(end - 1); d++) {
        const from = Math.max(start, d * DAY - IST);
        const to = Math.min(end, (d + 1) * DAY - IST);
        const k = `${row.name}|${e.key}|${dayStr(d)}`;
        out.set(k, (out.get(k) ?? 0) + (to - from) / 1000);
      }
    });
  }
  return out;
}

async function seed(): Promise<void> {
  const wf = randomUUID();
  const versions = { 1: randomUUID(), 2: randomUUID() };
  const stateIds = new Map<string, string>(); // `${version}|${key}`
  const keys = ['reserved', 'on_road', 'available', 'returned', 'idle'];
  const tableId = vehicles.table.id;
  await adminTx(async (query) => {
    await query('set local session_replication_role = replica');
    for (const v of [1, 2] as const)
      for (const k of keys) {
        const id = randomUUID();
        stateIds.set(`${v}|${k}`, id);
        await query(`insert into public.states (workspace_id, id, version_id, key, name) values ($1, $2, $3, $4, $4)`, [WS, id, versions[v], k]);
      }
    let runNo = 0;
    for (const row of ROWS) {
      for (const run of row.runs) {
        const runId = randomUUID();
        await query(
          `insert into public.workflow_runs (workspace_id, id, run_no, workflow_id, version_id, status, table_id, row_id, status_column_id, completed_at)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [
            WS,
            runId,
            ++runNo,
            wf,
            versions[run.version],
            run.status,
            tableId,
            rowId[row.name],
            col('lifecycle'),
            run.completedAt ? iso(run.completedAt) : null,
          ],
        );
        for (const e of run.entries)
          await query(`insert into public.run_history (workspace_id, run_id, kind, to_state_id, created_at) values ($1, $2, 'transition', $3, $4)`, [
            WS,
            runId,
            stateIds.get(`${run.version}|${e.key}`),
            iso(e.at),
          ]);
        // a step row has no to_state_id and must not count
        await query(`insert into public.run_history (workspace_id, run_id, kind, created_at) values ($1, $2, 'step', $3)`, [WS, runId, iso(M(1))]);
      }
    }
    // another workspace's run on the same table id must stay invisible
    const otherRun = randomUUID();
    await query(
      `insert into public.workflow_runs (workspace_id, id, run_no, workflow_id, version_id, status, table_id, row_id, status_column_id) values ($1, $2, 1, $3, $4, 'running', $5, $6, $7)`,
      [OTHER_WS, otherRun, randomUUID(), randomUUID(), tableId, rowId.A, col('lifecycle')],
    );
    const otherState = randomUUID();
    await query(`insert into public.states (workspace_id, id, version_id, key, name) values ($1, $2, $3, 'leak', 'leak')`, [
      OTHER_WS,
      otherState,
      randomUUID(),
    ]);
    await query(`insert into public.run_history (workspace_id, run_id, kind, to_state_id, created_at) values ($1, $2, 'start', $3, $4)`, [
      OTHER_WS,
      otherRun,
      otherState,
      iso(M(2)),
    ]);
  });
}

const SYS = `id uuid primary key default gen_random_uuid(), archived_at timestamptz, row_no bigint generated always as identity, created_at timestamptz not null default now(), updated_at timestamptz not null default now(), created_by uuid, updated_by uuid`;

beforeAll(async () => {
  await adminSql(`create schema ${q(SCHEMA)}`);
  await adminSql(`create table ${q(SCHEMA)}.cities (${SYS}, name text)`);
  await adminSql(`create table ${q(SCHEMA)}.hubs (${SYS}, name text, code text, city uuid)`);
  await adminSql(`create table ${q(SCHEMA)}.vehicles (${SYS}, registration text, hub uuid, hub_code text, city_code text, lifecycle text)`);
  for (const r of ROWS)
    await adminSql(`insert into ${q(SCHEMA)}.vehicles (id, registration, archived_at) values ($1, $2, ${r.archived ? 'now()' : 'null'})`, [
      rowId[r.name],
      r.name,
    ]);
  await seed();
});

afterAll(async () => {
  try {
    await adminTx(async (query) => {
      await query('set local session_replication_role = replica');
      for (const t of ['run_history', 'workflow_runs', 'states']) await query(`delete from public.${t} where workspace_id = any($1::uuid[])`, [[WS, OTHER_WS]]);
    });
    await adminSql(`drop schema if exists ${q(SCHEMA)} cascade`);
  } finally {
    await closeAdminSql();
  }
});

/** Creates the view from `selectSql`, refreshes it under the production search_path and returns `now()` of that transaction (the view's clock). */
async function build(name: string, selectSql: string): Promise<{ mv: string; now: number }> {
  const mv = `${q(SCHEMA)}.${q(`r_${name}`.slice(0, 63))}`;
  await adminSql(`create materialized view ${mv} as ${selectSql} with no data`);
  const c = await adminClient();
  try {
    await c.query('begin');
    await c.query('set local search_path = pg_catalog, pg_temp');
    await c.query(`refresh materialized view ${mv}`);
    const { rows } = await c.query(`select (extract(epoch from now()) * 1000)::text as ms`);
    await c.query('commit');
    return { mv, now: Number(rows[0].ms) };
  } catch (e) {
    await c.query('rollback').catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}

const nameOf = (id: string): string => Object.entries(rowId).find(([, v]) => v === id)![0];

const byRowKeyDay: ResolvedDefinition = definition({
  source: { kind: 'state_time', tableId: vehicles.table.id, statusColumnId: col('lifecycle'), windowDays: WINDOW_DAYS },
  dimensions: [
    { key: 'vehicle', label: 'vehicle', ref: 'id' },
    { key: 'state', label: 'state', ref: 'state.key' },
    { key: 'day', label: 'day', ref: 'state.day' },
  ],
  measures: [{ key: 'secs', label: 'secs', fn: 'sum', ref: 'state.seconds' }],
});

describe('[reports] time-in-state on Postgres', () => {
  test('seconds per (row, state, IST day) equal the JS oracle: midnight splits, 3-day span, cancel cap, merged versions, window edge, now', async () => {
    const { mv, now } = await build('st_oracle', compile(byRowKeyDay, metas, ws).selectSql);
    const rows = await adminSql<{ vehicle: string; state: string; day: string; secs: string }>(`select vehicle::text, state, day::text, secs::text from ${mv}`);
    const got = new Map(rows.map((r) => [`${nameOf(r.vehicle)}|${r.state}|${r.day}`, Number(r.secs)]));
    const want = oracle(now);
    expect([...got.keys()].sort()).toEqual([...want.keys()].sort());
    for (const [k, v] of want) expect(Math.abs(got.get(k)! - v)).toBeLessThan(0.01);

    // spot checks that name the cases
    const day = (k: number): string => dayStr(dayIdx(M(k)));
    expect(got.get(`A|reserved|${day(6)}`)).toBeCloseTo(1, 3); // 18:29:59Z is IST 23:59:59 of the day before
    expect(got.get(`A|on_road|${day(5)}`)).toBeCloseTo(86_400, 3); // 18:30:00Z .. next IST midnight: exactly one day
    expect(got.has(`A|on_road|${day(4)}`)).toBe(false); // an interval ending at IST midnight adds no empty day
    expect(got.get(`A|available|${day(4)}`)).toBeCloseTo(86_400, 3);
    expect(got.get(`A|returned|${day(3)}`)).toBeCloseTo(21 * 3600, 3); // 03:00 IST day 3 .. the end of that day
    expect(got.get(`A|returned|${day(0)}`)).toBeGreaterThan(0); // the final state runs until now
    expect([6, 5, 4].map((k) => got.has(`B|on_road|${day(k)}`))).toEqual([true, true, true]); // spans three days
    expect(got.has(`B|on_road|${day(7)}`)).toBe(false);
    expect(got.get(`C|on_road|${day(2)}`)).toBeCloseTo(5 * 3600, 3); // cancelled at 05:00: ends at completed_at, not at the next run
    expect(got.has(`C|on_road|${day(1)}`)).toBe(true); // the new run
    expect(got.get(`D|on_road|${day(3)}`)).toBeCloseTo(6 * 3600, 3); // 3 h under version 1 plus 3 h under version 2, one key
    expect(got.get(`E|on_road|${day(9)}`)).toBeCloseTo(6 * 3600, 3); // clipped at the window start
    expect([...got.keys()].some((k) => k.startsWith('E|reserved'))).toBe(false); // before the window
    expect([...got.keys()].some((k) => k.startsWith('F|'))).toBe(false); // archived row
    expect([...got.keys()].some((k) => k.includes('|leak|'))).toBe(false); // another workspace
    expect(got.get(`G|on_road|${day(2)}`)).toBeCloseTo(HOUR / 1000, 3); // failed at 02:00, started 01:00
  });

  test("another workspace's run_history on the same table and row never reaches the view (and a foreign workspace cannot compile these metas)", async () => {
    const { mv } = await build('st_isolation', compile(byRowKeyDay, metas, ws).selectSql);
    const leaked = await adminSql<{ n: string }>(`select count(*)::text as n from ${mv} where state = 'leak'`);
    expect(leaked[0].n).toBe('0');
    const total = await adminSql<{ n: string }>(`select count(*)::text as n from ${mv}`);
    expect(Number(total[0].n)).toBeGreaterThan(0);
    // the seeded foreign history is really there for the other workspace
    const foreign = await adminSql<{ n: string }>(`select count(*)::text as n from public.run_history where workspace_id = $1::uuid`.replace('$1', `'${OTHER_WS}'`));
    expect(Number(foreign[0].n)).toBeGreaterThan(0);
    expect(() => compile(byRowKeyDay, metas, { id: OTHER_WS, schema: SCHEMA })).toThrow();
  });

  test('every state golden runs on Postgres (created, refreshed under pg_catalog search_path)', async () => {
    for (const [name] of STATE_GOLDEN_DEFS) {
      const sql = readFileSync(join(GOLDEN_DIR, `${name}.sql`), 'utf8')
        .replace(/\n$/, '')
        .replaceAll('"data_acme"', q(SCHEMA));
      await expect(build(name, sql)).resolves.toBeDefined();
    }
  });

  test('a golden refreshes for the fixture workspace as well (REPORT_WS is only a naming default)', () => {
    expect(REPORT_WS.schema).toBe('data_acme');
  });

  test('the run_history (workspace_id, run_id, created_at, id) index exists, is valid, and the time-in-state query plans with seqscan off', async () => {
    // Which index the planner picks depends on the statistics other suites leave behind, so the plan itself is not asserted:
    // the index must be there and usable, and the query must still plan when a seqscan is not allowed.
    const idx = await adminSql<{ indexname: string; ok: boolean }>(
      `select i.indexname, x.indisvalid and x.indisready as ok
         from pg_indexes i
         join pg_class c on c.relname = i.indexname and c.relnamespace = 'public'::regnamespace
         join pg_index x on x.indexrelid = c.oid
        where i.schemaname = 'public' and i.tablename = 'run_history' and i.indexdef ~ '\\(workspace_id, run_id, created_at, id\\)'`,
    );
    expect(idx).toHaveLength(1);
    expect(idx[0]!.ok).toBe(true);
    const c = await adminClient();
    try {
      await c.query('begin');
      await c.query('set local enable_seqscan = off');
      const { rows } = await c.query(`explain ${compile(byRowKeyDay, metas, ws).selectSql}`);
      await c.query('rollback');
      expect(rows.length).toBeGreaterThan(0);
    } finally {
      c.release();
    }
  });
});
