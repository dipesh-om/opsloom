// Loads generated Sample Ops lines through the CE-M import path (cleanup-2 plan, Task 10; docs/reference/features/migration-import.md).
// Rows, adopted runs and run history go through one migration batch per (kind, table), in link order, in chunks that respect the
// limits of `@wb/types`. Every row carries its own id, so a re-run upserts the same rows.

import { MIGRATION_BATCH_MAX_ROWS, MIGRATION_HISTORY_BATCH_MAX_ENTRIES, MIGRATION_RUNS_MAX_ITEMS } from '../../../packages/types/src/migration.ts';
import { IMPORT_VERSION } from './rows.mjs';
import { rowId } from './ids.mjs';

/** The states of each Sample Ops workflow in the order a run walks them; history entry `i` goes from `[i]` to `[i + 1]`. */
export const STATE_ORDER = Object.freeze({
  work_order: Object.freeze(['open', 'assigned', 'in_progress', 'done', 'invoiced']),
  inspection: Object.freeze(['draft', 'submitted', 'approved']),
});

/** Transitions whose actor a later transition may not repeat (`fourEyes.notActorOf`): the importer names who did them. */
export const FOUR_EYES = Object.freeze({ work_order: Object.freeze(['complete']), inspection: Object.freeze([]) });

const SOURCE = 'sample-ops-generator';
const STATUS_COLUMN = 'status';

/**
 * Window + key + client. `ownerApi` is the workspace owner's `/v1` client (apiAs); the migration key is only ever sent to the batch
 * routes, through `fetchImpl`. The returned client opens batches lazily and remembers them by (kind, table).
 * @param {{post: Function}} ownerApi
 * @param {string} ws
 * @param {{ baseUrl: string, fetchImpl?: typeof fetch, importVersion?: string, sleep?: (ms: number) => Promise<void> }} o
 */
export async function openImport(ownerApi, ws, { baseUrl, fetchImpl = globalThis.fetch, importVersion = IMPORT_VERSION, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  await ownerApi.post(`/v1/workspaces/${ws}/migration/window`, { hours: 1 });
  const minted = await ownerApi.post(`/v1/workspaces/${ws}/api-keys`, { name: 'sample-ops-import', scopes: ['migration:write'] });
  const root = `${baseUrl.replace(/\/$/, '')}/v1/workspaces/${ws}/migration/batches`;
  const batches = new Map();
  const histories = new Map(); // table -> { seq, entries } : a history batch takes at most MIGRATION_HISTORY_BATCH_MAX_ENTRIES

  const post = async (path, body) => {
    for (let attempt = 0; ; attempt++) {
      const res = await fetchImpl(`${root}${path}`, { method: 'POST', headers: { authorization: `Bearer ${minted.key}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }).catch((e) => {
        throw new Error(`migration ${path || '/'}: ${e.message} (${e.cause?.code ?? e.cause?.message ?? 'no cause'})`, { cause: e });
      });
      const text = await res.text();
      const parsed = text ? JSON.parse(text) : null;
      // 429: the call was refused before it ran, so it is safe to send again once the limiter has refilled
      if (res.status === 429 && attempt < 30) {
        await sleep(Math.max(1, Number(res.headers?.get?.('retry-after')) || 2) * 1000);
        continue;
      }
      if (!res.ok) throw new Error(`migration ${path || '/'}: ${res.status} ${parsed?.code ?? ''} ${parsed?.message ?? ''} ${JSON.stringify(parsed?.details?.items?.slice(0, 3) ?? '')}`.trim());
      return parsed;
    }
  };

  return {
    keyId: minted.id,
    /** Time spent in the server per kind (rows, runs, history): where a slow import goes. */
    seconds: {},
    /** The batch id for `kind` on `tableId` (a ledger batch has no table). */
    async batch(kind, tableId, seq = 0) {
      const k = `${kind}/${tableId ?? ''}/${seq}`;
      // the promise is kept, so concurrent sends for one batch open it once
      if (!batches.has(k)) batches.set(k, post('', { key: `sample-ops-t2-${importVersion}-${kind}-${tableId ?? 'ledger'}${seq ? `-${seq}` : ''}`, kind, ...(tableId ? { tableId } : {}), source: SOURCE }).then((b) => b.id));
      return batches.get(k);
    },
    /** `lane`: calls of one batch wait for each other on the server (row lock), so each concurrent lane writes into batches of its own. */
    async send(kind, tableId, path, body, lane = 0) {
      let seq = lane * 1000;
      if (kind === 'history') {
        const n = (body.runs ?? []).reduce((a, r) => a + r.entries.length, 0);
        const hk = `${tableId}/${lane}`;
        const h = histories.get(hk) ?? { seq: 0, entries: 0 };
        if (h.entries + n > MIGRATION_HISTORY_BATCH_MAX_ENTRIES) {
          h.seq++;
          h.entries = 0;
        }
        h.entries += n;
        histories.set(hk, h);
        seq = lane * 1000 + h.seq;
      }
      const t = Date.now();
      try {
        return await post(`/${await this.batch(kind, tableId, seq)}/${path}`, body);
      } finally {
        const st = (this.seconds[kind] ??= { calls: 0, s: 0 });
        st.calls++;
        st.s += (Date.now() - t) / 1000;
      }
    },
    async closeBatches() {
      for (const id of await Promise.all(batches.values())) await post(`/${id}/close`, {});
      batches.clear();
    },
  };
}

/** Closes every open batch and the owner's window. */
export async function closeImport(client, ownerApi, ws) {
  await client.closeBatches();
  await ownerApi.del(`/v1/workspaces/${ws}/migration/window`);
}

const isRef = (v) => v && typeof v === 'object' && typeof v.ref === 'string' && Object.keys(v).length === 1;

/** Link cells take the target row id: `{ref:'sites/site-00001'}` becomes that row's id. */
export function resolveValues(values, { drop = [] } = {}) {
  const out = {};
  for (const [k, v] of Object.entries(values)) {
    if (drop.includes(k)) continue;
    if (isRef(v)) {
      const [table, key] = v.ref.split('/');
      out[k] = rowId(table, key);
    } else out[k] = v;
  }
  return out;
}

/** The adopted-run item and the history of one line that carries a `run`. */
export function runParts(line, { tableOf, workflowIds, actors, fourEyes = FOUR_EYES }) {
  const { run } = line;
  const order = STATE_ORDER[run.workflow];
  if (!order) throw new Error(`no state order for workflow ${run.workflow}`);
  if (order[run.history.length] !== run.state) throw new Error(`${line.table}/${line.key}: history of ${run.history.length} steps does not end in ${run.state}`);
  const userOf = (email) => actors?.get(email);
  const entries = run.history.map((h, i) => ({
    key: `${line.key}-${i + 1}-${h.transition}`,
    at: h.at,
    fromStateKey: order[i],
    toStateKey: order[i + 1],
    transitionKey: h.transition,
    ...(userOf(h.actor) ? { actorUserId: userOf(h.actor) } : {}),
  }));
  const priorActors = run.history
    .filter((h) => (fourEyes[run.workflow] ?? []).includes(h.transition))
    .map((h) => {
      const userId = userOf(h.actor);
      if (!userId) throw new Error(`${line.table}/${line.key}: no user id for ${h.actor}, who did ${h.transition}`);
      return { transitionKey: h.transition, userId };
    });
  const item = {
    workflowId: workflowIds[run.workflow],
    rowId: line.id,
    stateKey: run.state,
    startedAt: run.startedAt,
    // the server stamps the adoption entry at this instant and takes only history strictly before it, so it follows the last step by a second
    ...(run.history.length ? { stateEnteredAt: new Date(Date.parse(run.history.at(-1).at) + 1000).toISOString() } : {}),
    ...(priorActors.length ? { priorActors } : {}),
  };
  return { item, entries, workflowId: workflowIds[run.workflow] };
}

/**
 * @param {Awaited<ReturnType<typeof openImport>>} client
 * @param {AsyncIterable<{ table: string, key: string, id: string, values: object, run?: object }>} lines  in link order
 * @param {{ skip?: Set<string>, tableIds: Record<string, string>, workflowIds: Record<string, string>, actors?: Map<string, string>, timerPolicy?: string }} o
 *   `skip` holds `<table>/<key>` of the live-slice lines. The chunks of one table (rows, then their runs and history) are sent `concurrency` at a time;
 *   the next table starts when all of the table before are in (links point backwards).
 */
export async function loadLines(client, lines, { skip = new Set(), tableIds, workflowIds, actors, timerPolicy = 'from_adoption', concurrency = Number(process.env.SAMPLE_OPS_IMPORT_CONCURRENCY) || 16, log = () => {} }) {
  const totals = { rows: 0, runs: 0, history: 0 };
  let table = null;
  let rows = [];
  const inFlight = new Set();
  let failure = null;
  const freeLanes = Array.from({ length: concurrency }, (_, i) => i);

  /** One chunk: its rows, then their runs, then their history (a run needs its row, history needs its run). */
  const sendChunk = async (tableKey, chunk, lane) => {
    const tid = tableIds[tableKey];
    await client.send('rows', tid, 'rows', { rows: chunk.map((r) => r.row) }, lane);
    totals.rows += chunk.length;
    const runs = chunk.filter((r) => r.run).map((r) => r.run);
    for (let i = 0; i < runs.length; i += MIGRATION_RUNS_MAX_ITEMS) {
      await client.send('runs', tid, 'runs', { items: runs.slice(i, i + MIGRATION_RUNS_MAX_ITEMS).map((r) => r.item), timerPolicy }, lane);
    }
    totals.runs += runs.length;
    // history: at most 500 entries per call; the client rotates to a new batch at 5000
    const byWorkflow = new Map();
    for (const r of runs) {
      if (!byWorkflow.has(r.workflowId)) byWorkflow.set(r.workflowId, []);
      byWorkflow.get(r.workflowId).push({ workflowId: r.workflowId, rowId: r.item.rowId, entries: r.entries });
    }
    for (const list of byWorkflow.values()) {
      let call = [];
      let n = 0;
      const send = async () => {
        if (!call.length) return;
        const body = { runs: call };
        const count = n;
        call = [];
        n = 0;
        await client.send('history', tid, 'history', body, lane);
        totals.history += count;
      };
      for (const r of list) {
        if (r.entries.length === 0) continue;
        if (n + r.entries.length > 500) await send();
        call.push(r);
        n += r.entries.length;
      }
      await send();
    }
  };

  /** Starts a chunk once fewer than `concurrency` are in flight; a failure stops the load at the next chunk. */
  const schedule = async (tableKey, chunk) => {
    while (inFlight.size >= concurrency && !failure) await Promise.race(inFlight);
    if (failure) throw failure;
    const lane = freeLanes.pop();
    const p = sendChunk(tableKey, chunk, lane).catch((e) => {
      failure ??= e;
    });
    inFlight.add(p);
    p.finally(() => {
      inFlight.delete(p);
      freeLanes.push(lane);
    });
  };
  const drain = async () => {
    while (inFlight.size) await Promise.all(inFlight);
    if (failure) throw failure;
  };

  const flushRows = async () => {
    const chunk = rows;
    rows = [];
    await schedule(table, chunk);
  };

  for await (const line of lines) {
    if (skip.has(`${line.table}/${line.key}`)) continue;
    if (!tableIds[line.table]) throw new Error(`no table id for ${line.table}`);
    if (table !== null && line.table !== table) {
      if (rows.length) await flushRows();
      await drain(); // later tables link back to this one: it is all in before they start
      log(`${table} imported`);
    }
    table = line.table;
    rows.push({
      row: { id: line.id, values: resolveValues(line.values, { drop: line.run ? [STATUS_COLUMN] : [] }) },
      run: line.run ? runParts(line, { workflowIds, actors }) : null,
    });
    if (rows.length >= MIGRATION_BATCH_MAX_ROWS) await flushRows();
  }
  if (rows.length) await flushRows();
  await drain();
  if (table !== null) log(`${table} imported`);
  return totals;
}
