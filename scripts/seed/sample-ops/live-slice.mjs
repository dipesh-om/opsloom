// The live slice (cleanup-2 plan, Task 10): about 1% of the runs are not imported but driven through the real API, so the engine's own
// transitions, timers and four-eyes run at least once per (workflow, non-terminal state) in the T2 data. `assertEngineContinues` then
// proves an adopted run behaves like any other.

import { fireTransition } from '../lib/api.mjs';
import { streamRng, shuffled } from '../lib/prng.mjs';
import { STATE_ORDER, resolveValues } from './load-import.mjs';

const TERMINAL = Object.freeze({ work_order: 'invoiced', inspection: 'approved' });
/** States whose workflow has a timer (SLA chase): an adopted run in one must have a `run_timers` row. */
export const TIMED_STATES = Object.freeze({ work_order: Object.freeze(['assigned']), inspection: Object.freeze([]) });

/**
 * At least one line per (workflow, non-terminal state), then random others up to `fraction` of all runs. Only lines no other line links to
 * (the runs of terminal states are linked by invoices, and are never picked).
 * @param {{ table: string, key: string, run?: { workflow: string, state: string } }[]} lines
 */
export function pickLiveSlice(lines, { fraction = 0.01, seed = 1 } = {}) {
  const runs = lines.filter((l) => l.run);
  const open = runs.filter((l) => l.run.state !== TERMINAL[l.run.workflow]);
  const picked = new Map();
  const seen = new Set();
  for (const l of open) {
    const k = `${l.run.workflow}/${l.run.state}`;
    if (!seen.has(k)) {
      seen.add(k);
      picked.set(`${l.table}/${l.key}`, l);
    }
  }
  const want = Math.ceil(runs.length * fraction);
  for (const l of shuffled(streamRng(seed, 'live-slice'), open)) {
    if (picked.size >= want) break;
    picked.set(`${l.table}/${l.key}`, l);
  }
  return [...picked.values()];
}

/**
 * Creates each row through `/v1` and walks the run through the real transitions of its history, as the user who did them.
 * @param {{post: Function}} api  owner client; `apiFor(email)` (optional) returns the client of the user who acts.
 * @param {object[]} slice
 * @param {{ concurrency?: number, tableIds: Record<string, string>, statusColumnIds: Record<string, string>, apiFor?: (email: string) => Promise<{post: Function}> | {post: Function} }} o
 */
export async function runLiveSlice(api, slice, { tableIds, statusColumnIds, apiFor = () => api, concurrency = 8 }) {
  let fired = 0;
  const one = async (line) => {
    const tid = tableIds[line.table];
    const { values } = line;
    const { status: _status, ...rest } = values;
    await api.post(`/v1/tables/${tid}/rows`, { id: line.id, values: resolveValues(rest) }, { idempotencyKey: `slice-row-${line.id}` });
    // a row of a table with a published workflow may already have its run (the engine starts it on create): start one only if it has none
    const status = api.get ? ((await api.get(`/v1/tables/${tid}/rows/${line.id}`)).statuses ?? []).find((x) => x.statusColumnId === statusColumnIds[line.table]) : undefined;
    const started = status?.run
      ? { id: status.run.id, state: { key: status.run.state?.key ?? status.run.state } }
      : await api.post(`/v1/tables/${tid}/rows/${line.id}/runs/${statusColumnIds[line.table]}`, { input: {} }, { idempotencyKey: `slice-run-${line.id}` });
    let state = started.state?.key;
    const order = STATE_ORDER[line.run.workflow];
    for (const [i, h] of line.run.history.entries()) {
      const actor = await apiFor(h.actor);
      const res = await fireTransition(actor, started.id, h.transition, { input: h.input ?? {}, idempotencyKey: `slice-${line.id}-${i}-${h.transition}` });
      state = res?.state?.key ?? res?.run?.state?.key ?? order[i + 1];
      fired++;
    }
    if (state !== line.run.state) throw new Error(`live slice: ${line.table}/${line.key} expected ${line.run.state}, got ${state}`);
  };
  // the picked lines are linked by no other line, so their walks are independent: a few at a time
  const queue = [...slice];
  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
    for (let line = queue.shift(); line; line = queue.shift()) await one(line);
  }));
  return { fired };
}

/** The transition that leaves each state of the linear Sample Ops workflows. */
export const NEXT = Object.freeze({
  work_order: Object.freeze({ open: 'assign', assigned: 'start', in_progress: 'complete', done: 'invoice' }),
  inspection: Object.freeze({ draft: 'submit', submitted: 'approve' }),
});

/**
 * For one adopted run per (workflow, state): the next transition succeeds, and a run in a timed state has a pending timer.
 * @param {{post: Function}} api
 * @param {(text: string, params?: unknown[]) => Promise<object[]>} sql  runs a read-only query as the table owner
 * @param {{ runId: string, workflow: string, state: string }[]} adopted
 * @param {{ apiFor?: (workflow: string, transition: string) => Promise<{post: Function}> | {post: Function}, inputFor?: (workflow: string, transition: string) => object }} [o]
 */
export async function assertEngineContinues(api, sql, adopted, { apiFor = () => api, inputFor = () => ({}) } = {}) {
  const seen = new Set();
  for (const a of adopted) {
    if ((TIMED_STATES[a.workflow] ?? []).includes(a.state)) {
      const rows = await sql("select 1 from run_timers where run_id = $1 and status = 'pending'", [a.runId]);
      if (rows.length === 0) throw new Error(`adopted run ${a.runId} in ${a.workflow}/${a.state} has no pending timer`);
    }
    const k = `${a.workflow}/${a.state}`;
    if (seen.has(k)) continue;
    seen.add(k);
    const next = NEXT[a.workflow]?.[a.state];
    if (!next) continue; // terminal
    await fireTransition(await apiFor(a.workflow, next), a.runId, next, { input: inputFor(a.workflow, next), idempotencyKey: `continue-${a.runId}-${next}` });
  }
}
