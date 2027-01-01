import { mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { dirname, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { ColumnDTO, TableDTO } from '@wb/types';
import { sql } from 'kysely';
import { ReplicaRouter } from '../../src/db/replica-router';
import type { TenantContext } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { AccessService } from '../../src/modules/access/access.service';
import { TypeBackfillConsumer } from '../../src/modules/tables/ddl/type-backfill.consumer';
import { quoteIdent } from '../../src/modules/tables/ddl/physical';
import { columnPhysicalOf, relOf } from '../support/physical';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, adminTx } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace } from '../support/factories';
import { FakeRowAccess } from '../support/fake-access';
import { as } from '../support/http';
import { runMaintenanceJobs } from '../support/jobs';
import { SEED } from '../support/tokens';

// Task 15b perf spec (Rev 7 H5, Rev 7b F11): DDL on a large table does not block reads and writes beyond the swap.
//
//   WB_PERF=1 [WB_PERF_ROWS=1000000] npm -w @wb/server run test:perf -- ddl_online
//
// Not part of any normal run (test/jest-int.config.ts does not reach test/perf; without WB_PERF=1 the suite is skipped).
// Under a read/write load (4 clients) it runs addColumn, setUnique and a text -> number changeColumnType (shadow
// column + backfill + flagged swap) and writes docs/operations/perf/ddl-online-1m.md with the measured numbers. The load runs in
// the same process and event loop as the jobs and the app (a stand-in for a separate client fleet), so latencies
// include that contention. `list_filtered` is a keyset query through DbService as the member (there is no list
// endpoint on this branch; the query is B's).

const ROWS = Number(process.env.WB_PERF_ROWS ?? 1_000_000);
const ENABLED = process.env.WB_PERF === '1';
if (!ENABLED) process.stderr.write('ddl_online.perf-spec: SKIPPED (set WB_PERF=1 to run; WB_PERF_ROWS overrides the 1,000,000 rows)\n');
const suite = ENABLED ? describe : describe.skip;

interface Sample {
  op: string;
  startedAt: number;
  ms: number;
  status: number;
  code?: string;
}
interface Window {
  kind: string;
  start: number;
  end: number;
}

const sleep = (ms: number) => new Promise<void>((res) => setTimeout(res, ms));
const hex = (id: string): string => id.replace(/-/g, '');
const overlaps = (s: Sample, w: Window): boolean => s.startedAt <= w.end && s.startedAt + s.ms >= w.start;
const inAny = (s: Sample, ws: Window[]): boolean => ws.some((w) => overlaps(s, w));
const pct = (xs: number[], q: number): number => (xs.length === 0 ? 0 : [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(q * xs.length))]);

const fakeAccess = new FakeRowAccess();
let t: TestApp;
let backfill: TypeBackfillConsumer;
let db: DbService;
let ws: string;

beforeAll(async () => {
  if (!ENABLED) return;
  t = await createTestApp({ providers: [fakeAccess.provider()] });
  fakeAccess.delegateTo(t.app.get(AccessService));
  jest.spyOn(t.app.get(ReplicaRouter), 'replayedPast').mockResolvedValue(true);
  backfill = t.app.get(TypeBackfillConsumer);
  db = t.app.get(DbService);
  ws = (await makeWorkspace('alice', { bob: 'admin' })).id;
});
afterAll(async () => {
  if (!ENABLED) return;
  await dropCreatedWorkspaces();
  await t?.close();
});

const ctxOfBob = (): TenantContext => ({ workspaceId: ws, actor: { kind: 'user', userId: SEED.users.bob, roles: [], attributes: {} }, requestId: 'perf-list' });

/** The read/write load: `clients` loops, each op every `everyMs`, recording {op, startedAt, ms, status}. */
function startLoad(tbl: TableDTO, nameCol: ColumnDTO, rowIds: string[], opts: { clients: number; everyMs: number; ops: string[] }) {
  const samples: Sample[] = [];
  let stopped = false;
  const worker = async (k: number) => {
    const rel = await relOf(adminSql, tbl.id);
    const nameSql = sql.raw(quoteIdent(await columnPhysicalOf(adminSql, nameCol.id)));
    const mine = rowIds.filter((_, i) => i % opts.clients === k);
    const versions = new Map<string, number>(mine.map((id) => [id, 1]));
    for (let i = 0; !stopped; i++) {
      const op = opts.ops[i % opts.ops.length];
      const id = mine[i % mine.length];
      const startedAt = Date.now();
      const t0 = performance.now();
      let status = 0;
      let code: string | undefined;
      try {
        if (op === 'list_filtered') {
          await db.withTenant(ctxOfBob(), (tx) => sql`select id from ${sql.raw(rel)} where ${nameSql} = ${'name' + (i % 1000)} order by id limit 50`.execute(tx));
          status = 200;
        } else if (op === 'get') {
          status = (await as('bob').get(`/v1/tables/${tbl.id}/rows/${id}`)).status;
        } else if (op === 'patch') {
          const r = await as('bob').patch(`/v1/tables/${tbl.id}/rows/${id}`).send({ values: { name: `p${i}` }, expectedVersion: versions.get(id) });
          status = r.status;
          if (r.status === 200) versions.set(id, r.body.version);
          else code = r.body?.code;
        } else {
          const r = await as('bob').post(`/v1/tables/${tbl.id}/rows`).send({ values: { name: `c${k}_${i}` } });
          status = r.status;
          if (r.status >= 400) code = r.body?.code;
        }
      } catch (err) {
        status = 599;
        code = String((err as Error).message).slice(0, 80);
      }
      samples.push({ op, startedAt, ms: performance.now() - t0, status, code });
      await sleep(opts.everyMs);
    }
  };
  const running = Array.from({ length: opts.clients }, (_, k) => worker(k));
  return {
    async stop(): Promise<Sample[]> {
      stopped = true;
      await Promise.all(running);
      return samples;
    },
  };
}

interface Phase {
  name: string;
  ms: number;
  note?: string;
  /** wall-clock ms of the step (Date.now()), to attribute a slow request to the step it overlapped */
  start?: number;
  end?: number;
}

async function writePerfReport(file: string, samples: Sample[], swaps: Window[], phases: Phase[], extra: { rows: number; swapMs: number | null; wallMs: number; loadStart: number }): Promise<string> {
  const loadStart = extra.loadStart;
  const pgVersion = (await adminSql<{ server_version: string }>('show server_version'))[0].server_version;
  const row = (label: string, xs: Sample[]) => {
    const ms = xs.map((s) => s.ms);
    return `| ${label} | ${xs.length} | ${pct(ms, 0.5).toFixed(0)} | ${pct(ms, 0.95).toFixed(0)} | ${pct(ms, 0.99).toFixed(0)} | ${Math.max(0, ...ms).toFixed(0)} |`;
  };
  const ops = [...new Set(samples.map((s) => s.op))];
  const outside = samples.filter((s) => !inAny(s, swaps));
  const inside = samples.filter((s) => inAny(s, swaps));
  // The plan's three bars, stated as a verdict at the top of the report (the test asserts the same three below).
  const overOutside = outside.filter((s) => s.ms > 500).length;
  const overInside = inside.filter((s) => s.ms > 3_500).length;
  const badStatus = samples.filter((s) => s.status >= 400 && !(s.status === 409 && s.code === 'schema_changed')).length;
  const missed = [
    overOutside > 0 ? `outside the swap ${overOutside} of ${outside.length} requests took over 500 ms (max ${Math.max(0, ...outside.map((s) => s.ms)).toFixed(0)} ms)` : null,
    overInside > 0 ? `${overInside} requests overlapping the swap took over 3,500 ms` : null,
    badStatus > 0 ? `${badStatus} requests failed with a status other than 409 schema_changed` : null,
  ].filter((x): x is string => x !== null);
  const verdict =
    missed.length === 0
      ? '**Result: all bars met on this host** (outside the swap ≤ 500 ms, overlapping the swap ≤ 3,500 ms, no errors other than 409 schema_changed).'
      : `**Result: bar missed on this host** — ${missed.join('; ')}. The perf test fails on this run; see "Slowest requests outside the swap" for where they fell.`;
  const statusCounts = new Map<string, number>();
  for (const s of samples) {
    const k = `${s.status}${s.code ? ` ${s.code}` : ''}`;
    statusCounts.set(k, (statusCounts.get(k) ?? 0) + 1);
  }
  const lines = [
    '# DDL on a large table under load (Task 15b, Rev 7 H5 / Rev 7b F11)',
    '',
    `Generated by \`apps/server/test/perf/ddl_online.perf-spec.ts\` (\`WB_PERF=1 npm -w @wb/server run test:perf -- ddl_online\`). Numbers below are measured, not estimated.`,
    '',
    `- Rows: ${extra.rows.toLocaleString('en-US')} (\`qty\` text of numeric strings, \`name\` text with btree + trigram indexes)`,
    `- Host: ${os.cpus().length} vCPU ${os.cpus()[0]?.model ?? ''}, ${(os.totalmem() / 2 ** 30).toFixed(0)} GiB RAM, PostgreSQL ${pgVersion}, Node ${process.version}`,
    `- Load: 4 clients, one op every 20 ms each, ops list_filtered / get / patch / create, in the same process as the app and the job runner`,
    `- Wall time of the DDL run under load: ${(extra.wallMs / 1000).toFixed(1)} s; ${samples.length} requests sampled`,
    '',
    verdict,
    '',
    '## DDL phases',
    '',
    '| step | wall ms | note |',
    '| --- | ---: | --- |',
    ...phases.map((p) => `| ${p.name} | ${p.ms.toFixed(0)} | ${p.note ?? ''} |`),
    '',
    `Swap (transaction window, from the audit entry \`column.change_type\`.\`data.swapMs\`): **${extra.swapMs === null ? 'n/a' : `${extra.swapMs} ms`}**; swap windows observed: ${swaps.map((w) => `${w.end - w.start} ms (${w.kind})`).join(', ') || 'none'}.`,
    '',
    '## Request latency (ms)',
    '',
    'Outside the swap window(s):',
    '',
    '| op | n | p50 | p95 | p99 | max |',
    '| --- | ---: | ---: | ---: | ---: | ---: |',
    ...ops.map((op) => row(op, outside.filter((s) => s.op === op))),
    row('all', outside),
    '',
    'Overlapping a swap window:',
    '',
    '| op | n | p50 | p95 | p99 | max |',
    '| --- | ---: | ---: | ---: | ---: | ---: |',
    ...ops.map((op) => row(op, inside.filter((s) => s.op === op))),
    row('all', inside),
    '',
    '## Slowest requests outside the swap',
    '',
    '| op | ms | at (s from load start) | overlapping step |',
    '| --- | ---: | ---: | --- |',
    ...[...outside]
      .sort((a, b) => b.ms - a.ms)
      .slice(0, 8)
      .map((s) => `| ${s.op} | ${s.ms.toFixed(0)} | ${((s.startedAt - loadStart) / 1000).toFixed(1)} | ${phases.find((p) => p.start !== undefined && p.end !== undefined && s.startedAt <= p.end && s.startedAt + s.ms >= p.start)?.name ?? 'between steps'} |`),
    '',
    '## Statuses',
    '',
    '| status | n |',
    '| --- | ---: |',
    ...[...statusCounts].sort().map(([k, n]) => `| ${k} | ${n} |`),
    '',
    '## Bars',
    '',
    `- outside the swap: no request over 500 ms: ${overOutside} over (max ${Math.max(0, ...outside.map((s) => s.ms)).toFixed(0)} ms) — ${overOutside === 0 ? 'met' : 'MISSED'}`,
    `- inside the swap: no request over 3,500 ms: ${overInside} over (max ${Math.max(0, ...inside.map((s) => s.ms)).toFixed(0)} ms) — ${overInside === 0 ? 'met' : 'MISSED'}`,
    `- errors other than 409 schema_changed: ${badStatus} — ${badStatus === 0 ? 'met' : 'MISSED'}`,
    '',
  ];
  const abs = resolve(__dirname, '../../../..', file);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, lines.join('\n'));
  return abs;
}

suite('[tables] DDL on a 1M-row table does not block reads and writes beyond the swap', () => {
  jest.setTimeout(3_600_000);

  test('addColumn, setUnique and changeColumnType under a read/write load', async () => {
    const tbl = await makeTable(ws, 'bob', 'perf_ddl', [colReq('text', { key: 'name' }), colReq('text', { key: 'qty' })]);
    const name = tbl.columns.find((c) => c.key === 'name') as ColumnDTO;
    const qty = tbl.columns.find((c) => c.key === 'qty') as ColumnDTO;
    const rel = await relOf(adminSql, tbl.id);

    const tSeed = performance.now();
    await adminTx(async (q) => {
      await q(`set local session_replication_role = replica`);
      await q(`insert into ${rel} (${await columnPhysicalOf(adminSql, name.id)}, ${await columnPhysicalOf(adminSql, qty.id)}) select 'name' || (g % 1000), g::text from generate_series(1, $1::int) g`, [ROWS]);
    });
    await adminSql(`analyze ${rel}`);
    const seedMs = performance.now() - tSeed;
    // 400 rows spread evenly over the whole table (row_no stride), as users touch rows all over it
    const stride = Math.max(1, Math.floor(ROWS / 400));
    const rowIds = (await adminSql<{ id: string }>(`select id from ${rel} where row_no % ${stride} = 0 order by row_no limit 400`)).map((r) => r.id);

    const swaps: Window[] = [];
    let swapStart = 0;
    backfill.hooks.beforeSwap = async () => void (swapStart = Date.now());
    backfill.hooks.afterSwap = async () => void swaps.push({ kind: 'swap', start: swapStart, end: Date.now() });
    let batches = 0;
    backfill.hooks.afterBatch = async () => void batches++;

    const phases: Phase[] = [{ name: `seed ${ROWS.toLocaleString('en-US')} rows + analyze (before the load)`, ms: seedMs }];
    const timed = async (label: string, fn: () => Promise<unknown>, note?: () => string) => {
      const t0 = performance.now();
      const start = Date.now();
      await fn();
      phases.push({ name: label, ms: performance.now() - t0, note: note?.(), start, end: Date.now() });
    };

    const load = startLoad(tbl, name, rowIds, { clients: 4, everyMs: 20, ops: ['list_filtered', 'get', 'patch', 'create'] });
    const tRun = performance.now();
    const loadStart = Date.now();
    await sleep(2_000); // a baseline before any DDL
    let code!: ColumnDTO;
    await timed('addColumn code (request: metadata only, pending build)', async () => {
      const r = await as('bob').post(`/v1/tables/${tbl.id}/columns`).send(colReq('text', { key: 'code' }));
      expect(r.status).toBe(201);
      code = r.body as ColumnDTO;
    });
    await timed('build_index for code (create index concurrently x2)', () => runMaintenanceJobs(t));
    await timed('setUnique code (request)', async () => {
      const r = await as('bob').put(`/v1/columns/${code.id}/unique`).send({ value: true });
      expect(r.status).toBe(200);
    });
    await timed('build_index for unique code (concurrently)', () => runMaintenanceJobs(t));
    await timed('changeColumnType qty text -> number (request: shadow column + trigger)', async () => {
      const r = await as('bob').post(`/v1/columns/${qty.id}/change-type`).send({ type: 'number', dryRun: false });
      expect(r.status).toBe(200);
      expect(r.body.warnings).toEqual(['large_table', 'backfill_queued']);
    });
    await timed('change_type_backfill: batches + index + flagged swap + release', () => runMaintenanceJobs(t), () => `${batches} backfill batches of 5,000`);
    await sleep(2_000);
    const wallMs = performance.now() - tRun;
    const samples = await load.stop();

    const swapMs = (await adminSql<{ ms: number }>(`select (data ->> 'swapMs')::int ms from public.audit_log where workspace_id = $1 and target_id = $2 and action = 'column.change_type' order by created_at desc limit 1`, [ws, qty.id]))[0]?.ms ?? null;
    const file = await writePerfReport('docs/operations/perf/ddl-online-1m.md', samples, swaps, phases, { rows: ROWS, swapMs, wallMs, loadStart });
    process.stderr.write(`ddl_online.perf-spec: report written to ${file}\n`);

    expect(swaps).toHaveLength(1);
    expect(samples.filter((s) => !inAny(s, swaps) && s.ms > 500)).toEqual([]);
    expect(samples.filter((s) => inAny(s, swaps) && s.ms > 3_500)).toEqual([]);
    expect(samples.filter((s) => s.status >= 400 && !(s.status === 409 && s.code === 'schema_changed'))).toEqual([]);
  });
});
