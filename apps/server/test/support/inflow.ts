import { type InflowConnection, type InflowConnectionInput, type InflowRun, type InflowSync, type InflowSyncInput } from '@wb/types';
import { RUN_COLUMNS, toRunDTO, type RunRow } from '../../src/modules/inflow/runtime/runs.service';
import { adminSql } from './db';
import { as } from './http';
import { drainQueue } from './jobs';
import type { SeedUser } from './tokens';
import { deleteSecrets } from './secrets';

// Track E test support (02-interfaces.md §10 adds `makeConnection`; Tasks 6 and 8 add makeSync and runInflowToCompletion).

/**
 * A connection through `POST /v1/workspaces/:ws/inflow/connections` as `by` (default alice, a workspace owner, who holds
 * `manage_inflow`), optionally with its secret (`PUT …/secret`). Needs a running test app. Connections vanish with their
 * workspace; `dropConnections` removes ones made in a seeded workspace.
 */
export async function makeConnection(
  ws: string,
  input: InflowConnectionInput,
  opts: { secret?: string; by?: SeedUser } = {},
): Promise<InflowConnection> {
  const by = opts.by ?? 'alice';
  const r = await as(by).post(`/v1/workspaces/${ws}/inflow/connections`).send(input);
  if (r.status !== 201) throw new Error(`makeConnection failed: ${r.status} ${JSON.stringify(r.body)}`);
  const conn = r.body as InflowConnection;
  madeConnections.push(conn.id);
  if (opts.secret !== undefined) {
    const s = await as(by).put(`/v1/inflow/connections/${conn.id}/secret`).send({ secret: opts.secret });
    if (s.status !== 204) throw new Error(`makeConnection: setting the secret failed: ${s.status} ${JSON.stringify(s.body)}`);
    return { ...conn, hasSecret: true };
  }
  return conn;
}

const madeConnections: string[] = [];

/** Deletes connections (and their secrets) made by `makeConnection`, for tests that used a seeded workspace. */
export async function dropConnections(): Promise<void> {
  while (madeConnections.length) {
    const id = madeConnections.pop() as string;
    await deleteSecrets(`inflow:%:conn:${id}`);
    await adminSql(`delete from public.inflow_syncs where connection_id = $1`, [id]);
    await adminSql(`delete from public.inflow_connections where id = $1`, [id]);
  }
}

/**
 * A sync through `POST /v1/tables/:id/inflow/syncs` as `by` (default alice). `over` overrides the defaults: a manual,
 * full, keep-policy sync with an empty mapping and no upsert key. Needs a running test app. Syncs vanish with their
 * workspace; `dropSyncs` removes ones made in a seeded workspace.
 */
export async function makeSync(
  tableId: string,
  connectionId: string,
  over: Partial<InflowSyncInput> = {},
  opts: { by?: SeedUser } = {},
): Promise<InflowSync> {
  const input: InflowSyncInput = {
    connectionId,
    name: 'Sync',
    stream: 'endpoint',
    params: {},
    filters: null,
    trigger: 'manual',
    scheduleCron: null,
    mapping: [],
    upsertKeyColumnId: null,
    mode: 'full',
    cursorField: null,
    onDelete: 'keep',
    enabled: true,
    ...over,
  };
  const r = await as(opts.by ?? 'alice').post(`/v1/tables/${tableId}/inflow/syncs`).send(input);
  if (r.status !== 201) throw new Error(`makeSync failed: ${r.status} ${JSON.stringify(r.body)}`);
  const sync = r.body as InflowSync;
  madeSyncs.push(sync.id);
  return sync;
}

const madeSyncs: string[] = [];

/** Deletes syncs (and their webhook secrets) made by `makeSync`, for tests that used a seeded workspace. */
export async function dropSyncs(): Promise<void> {
  while (madeSyncs.length) {
    const id = madeSyncs.pop() as string;
    await deleteSecrets(`inflow:%:webhook:${id}`);
    await adminSql(`delete from public.inflow_syncs where id = $1`, [id]);
  }
}

const TERMINAL = new Set(['succeeded', 'partial', 'failed', 'cancelled']);

/** The run as the API shapes it, read straight from the database. */
export async function getRun(runId: string): Promise<InflowRun> {
  const rows = await adminSql<RunRow>(`select ${RUN_COLUMNS.join(', ')} from public.inflow_runs where id = $1`, [runId]);
  if (!rows[0]) throw new Error(`no run ${runId}`);
  return toRunDTO(rows[0]);
}

export interface CompletionOptions {
  /** Give up after this long (default 20000 ms) with the run's last state in the error. */
  timeoutMs?: number;
  /** Claim retries and delayed re-sends whether or not they are due (backoff waits of seconds are not waited out). */
  ignoreDelay?: boolean;
}

/**
 * Drives `inflow_jobs` on N's real runner (`drainQueue`: claim → prepare/perform/finish → ack, retry or dead
 * letter) until the run is `succeeded`, `partial`, `failed` or `cancelled`, and returns it. Works with or without
 * `createTestApp({ workers: true })`: with workers on, the pollers claim messages too and this only watches the run.
 * A message whose retry is scheduled ahead is waited for unless `ignoreDelay`. Never throws for a `failed` run:
 * the caller asserts on the status.
 */
export async function runInflowToCompletion(runId: string, opts: CompletionOptions = {}): Promise<InflowRun> {
  const deadline = Date.now() + (opts.timeoutMs ?? 20_000);
  for (;;) {
    await drainQueue('inflow_jobs', { ignoreDelay: opts.ignoreDelay, maxRounds: 5 });
    const run = await getRun(runId);
    if (TERMINAL.has(run.status)) return run;
    if (Date.now() > deadline) throw new Error(`run ${runId} did not finish in time: ${JSON.stringify(run)}`);
    await new Promise((r) => setTimeout(r, 40));
  }
}

/**
 * The query strings the mock server (`scripts/mocks/routes/inflow.mjs`) received for `path` (e.g. `/inflow/items`),
 * oldest first, flattened from `GET /inflow/requests` so a test can assert `queries.map((q) => q.page)`.
 */
export async function inflowRequests(mocksUrl: string, path: string): Promise<Record<string, string>[]> {
  const res = await fetch(`${mocksUrl}/inflow/requests?path=${encodeURIComponent(path)}`);
  if (!res.ok) throw new Error(`inflow/requests failed: ${res.status} ${await res.text()}`);
  return ((await res.json()) as { requests: { query: Record<string, string> }[] }).requests.map((r) => r.query);
}
