// The T2 load of Sample Ops (cleanup-2 plan, Task 11): the generated volume goes in through the migration import path, except a ~1% live
// slice that is driven through the real API; then the engine is shown to carry on from an adopted run.

import { generateRows } from './rows.mjs';
import { USERS } from './identity.mjs';
import { closeImport, loadLines, openImport } from './load-import.mjs';
import { assertEngineContinues, pickLiveSlice, runLiveSlice } from './live-slice.mjs';

const items = (v) => (Array.isArray(v) ? v : (v?.items ?? v?.rows ?? []));

/**
 * @param {{get: Function, post: Function, patch: Function, del: Function}} owner
 * @param {{ ws: string, server: string, apiFor: (email: string) => Promise<any>, sql: (text: string, params?: unknown[]) => Promise<object[]>,
 *   log?: (s: string) => void, lines?: () => AsyncIterable<object>, imp?: object }} o
 * @returns {Promise<{ rows: number, runs: number, history: number, slice: number }>}
 */
export async function loadRowsViaImport(owner, { ws, server, apiFor, sql, log = () => {}, lines = () => generateRows({ scale: 't2' }), imp = { openImport, closeImport, loadLines } }) {
  const t0 = Date.now();
  const lap = (what) => log(`${what} (${((Date.now() - t0) / 1000).toFixed(1)} s into the t2 load)`);
  const tableIds = {};
  for (const m of items(await owner.get(`/v1/workspaces/${ws}/modules`))) for (const t of m.tables ?? []) tableIds[t.key] = t.id;
  const workflowIds = {};
  for (const w of items(await owner.get(`/v1/workspaces/${ws}/workflows`))) if (!w.archivedAt && w.publishedVersionId) workflowIds[w.key] = w.id;
  const statusColumnIds = {};
  for (const t of ['work_orders', 'inspections']) {
    const col = (await owner.get(`/v1/tables/${tableIds[t]}`)).columns?.find((c) => c.type === 'status');
    if (!col) throw new Error(`sample-ops t2: table ${t} has no status column (apply the package first)`);
    statusColumnIds[t] = col.id;
  }

  // The one technician person stands for every generated technician (as in the T1 load): row scope and history actors name them.
  const technician = USERS.find((u) => u.role === 'technician');
  const byEmail = new Map(USERS.map((u) => [u.email, u]));
  const userOf = (email) => byEmail.get(email) ?? technician;
  const actors = { get: (email) => userOf(email).id };
  const all = [];
  for await (const l of lines()) all.push(l.table === 'technicians' ? { ...l, values: { ...l.values, member: technician.id } } : l);

  const slice = pickLiveSlice(all, { fraction: 0.01, seed: 1 });
  const skip = new Set(slice.map((l) => `${l.table}/${l.key}`));
  lap(`t2: ${all.length} lines generated, ${slice.length} for the live slice`);

  const client = await imp.openImport(owner, ws, { baseUrl: server });
  let totals;
  try {
    totals = await imp.loadLines(client, (async function* () { yield* all; })(), { skip, tableIds, workflowIds, actors });
  } finally {
    await imp.closeImport(client, owner, ws);
  }
  lap(`imported ${totals.rows} rows, ${totals.runs} runs, ${totals.history} history entries; server time ${JSON.stringify(Object.fromEntries(Object.entries(client.seconds ?? {}).map(([k, v]) => [k, `${v.calls} calls ${v.s.toFixed(0)} s`])))}`);

  const apis = new Map();
  const apiForEmail = async (email) => {
    const u = userOf(email);
    if (!apis.has(u.email)) apis.set(u.email, await apiFor(u.email));
    return apis.get(u.email);
  };
  const { fired } = await runLiveSlice(owner, slice, { tableIds, statusColumnIds, apiFor: apiForEmail });
  lap(`live slice: ${slice.length} rows, ${fired} transitions through the engine`);

  // one adopted (imported) run per workflow and state, plus the ids the engine knows them by
  const seen = new Map();
  for (const l of all) if (l.run && !skip.has(`${l.table}/${l.key}`) && !seen.has(`${l.run.workflow}/${l.run.state}`)) seen.set(`${l.run.workflow}/${l.run.state}`, l);
  const adopted = [];
  for (const l of seen.values()) {
    const row = await owner.get(`/v1/tables/${tableIds[l.table]}/rows/${l.id}`);
    const status = (row.statuses ?? []).find((s) => s.workflowId === workflowIds[l.run.workflow]);
    if (!status?.run?.id) throw new Error(`sample-ops t2: imported ${l.table}/${l.key} has no run`);
    adopted.push({ runId: status.run.id, workflow: l.run.workflow, state: l.run.state });
  }
  const ROLE = { assign: 'dispatcher', start: 'technician', complete: 'technician', invoice: 'finance', submit: 'technician', approve: 'supervisor' };
  await assertEngineContinues(owner, sql, adopted, { apiFor: (_w, transition) => apiForEmail(USERS.find((u) => u.role === ROLE[transition]).email), inputFor: (_w, transition) => (transition === 'complete' ? { labour_hours: 2 } : {}) });
  lap(`engine continues from ${adopted.length} adopted runs`);
  return { ...totals, slice: slice.length };
}
