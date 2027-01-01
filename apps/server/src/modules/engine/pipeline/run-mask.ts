// What a run detail may show a reader who cannot see some columns of the run's bound row (a column its access hides, or one the row's own
// state lock hides). Pure: `RunsService.get` hands in the hidden column keys and the transitions' mappings. The rule follows the row activity
// feed (collab/activity.service.ts `stripActivity`): history keeps what a write put in, so the reader gets no more of it than of the row.

export interface MaskTransition {
  key: string;
  mappings: unknown;
  readAs: string;
  transforms: unknown;
}
interface Hist {
  transitionKey: string | null;
  input: unknown;
  steps: unknown;
  changes: unknown;
}
interface Evt {
  tableId: string | null;
  rowId: string | null;
  payload: unknown;
}
/** The key of one event's row in `eventHidden`. */
export const eventRowKey = (tableId: string, rowId: string): string => `${tableId}:${rowId}`;
/**
 * What an event of a row with hidden columns keeps of its payload: ids only (a key an emitter's default payload copies from the run
 * context can hold any value, so a key survives only when its value has the shape of an id, and `rowId` / `tableId` only when they are the event's own).
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEEP_IDS = ['actionId', 'invokerId', 'actorId', 'syncRunId'];
function keptPayload(payload: Record<string, unknown>, tableId: string | null, rowId: string | null): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of KEEP_IDS) if (typeof payload[k] === 'string' && UUID.test(payload[k] as string)) out[k] = payload[k];
  if (payload.rowId === rowId && rowId !== null) out.rowId = rowId;
  if (payload.tableId === tableId && tableId !== null) out.tableId = tableId;
  return out;
}

/** The columns a run's `context.row` snapshot (a row-triggered run carries the whole trigger row) hides from the reader: drop them from the snapshot. */
export function maskContextRow(context: unknown, hidden: ReadonlySet<string>): unknown {
  if (!isObj(context) || !isObj(context.row)) return context;
  return {
    ...context,
    row: Object.fromEntries(Object.entries(context.row).filter(([k]) => !hidden.has(k))),
    ...(Array.isArray(context.changedColumns) ? { changedColumns: context.changedColumns.filter((k) => !hidden.has(String(k))) } : {}),
  };
}
interface Job {
  result: unknown;
  lastError: string | null;
}

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Removes, at any depth, every object key naming a hidden column. */
const dropKeys = (v: unknown, hidden: ReadonlySet<string>): unknown =>
  Array.isArray(v) ? v.map((x) => dropKeys(x, hidden)) : isObj(v) ? Object.fromEntries(Object.entries(v).filter(([k]) => !hidden.has(k)).map(([k, x]) => [k, dropKeys(x, hidden)])) : v;

export function maskRun<H extends Hist, E extends Evt, J extends Job>(
  hidden: ReadonlySet<string>,
  transitions: readonly MaskTransition[],
  parts: { history: H[]; events: E[]; jobs: J[]; eventHidden?: ReadonlyMap<string, ReadonlySet<string>> },
): { history: H[]; events: E[]; jobs: J[]; emptyContext: boolean } {
  // the events carry their own row's values (an emitter's default payload is the whole row; a row invoker's too), so each is masked by the columns hidden on ITS row, which may be another table's
  const events = parts.events.map((e) => {
    const h = e.tableId !== null && e.rowId !== null ? parts.eventHidden?.get(eventRowKey(e.tableId, e.rowId)) : undefined;
    if (!h || h.size === 0) return e;
    const payload = isObj(e.payload) ? e.payload : {};
    const kept = keptPayload(payload, e.tableId, e.rowId);
    return { ...e, payload: { ...kept, ...(Array.isArray(payload.changedColumns) ? { changedColumns: payload.changedColumns.filter((k) => !h.has(String(k))) } : {}) } };
  });
  if (hidden.size === 0) return { history: parts.history, events, jobs: parts.jobs, emptyContext: false };
  const mappingsOf = new Map(transitions.map((m) => [m.key, (isObj(m.mappings) ? m.mappings : {}) as Record<string, { column?: string }>]));
  // an input field lands in the column its transition maps it to, else in the one of its own name
  const landsHidden = (key: string | null, field: string): boolean => {
    const m = key === null ? undefined : mappingsOf.get(key);
    const mapped = m && Object.hasOwn(m, field) ? m[field]?.column : undefined;
    return hidden.has(typeof mapped === 'string' ? mapped : field);
  };
  const history = parts.history.map((h) => ({
    ...h,
    // the input fields that land in a hidden column
    input: isObj(h.input) ? Object.fromEntries(Object.entries(h.input).filter(([f]) => !landsHidden(h.transitionKey, f))) : h.input,
    // step logs name cells by key and their free-text `message` may quote a value
    steps: Array.isArray(h.steps) ? (dropKeys(h.steps, hidden) as unknown[]).map((st) => (isObj(st) ? Object.fromEntries(Object.entries(st).filter(([k]) => k !== 'message')) : st)) : h.steps,
    // the array shape loses the hidden columns; the context-path shape cannot be attributed to a column, so it is emptied
    changes: Array.isArray(h.changes) ? h.changes.filter((c: unknown) => !(isObj(c) && hidden.has(String(c.column)))) : isObj(h.changes) ? {} : h.changes,
  }));
  // a job's `result` and `lastError` may quote an upstream answer or a value
  const jobs = parts.jobs.map((j) => ({ ...j, result: null, lastError: null }));
  // the run context holds input mapped to `run` paths (typed by the reader's side, not a cell) and what a transform wrote. A transform can copy a
  // hidden cell into it whatever `read_as` says (a rule transform reads every column), so any workflow with a transform empties it
  const emptyContext = transitions.some((m) => Array.isArray(m.transforms) && m.transforms.length > 0);
  return { history, events, jobs, emptyContext };
}

/** The `{ to, from }` diff the start entry keeps of a row-triggered run's input: the snapshot a `changes` object holds, as the context-shaped value `snapshotOf` resolves. */
export function snapshotOfChanges(changes: unknown, input: unknown): Record<string, unknown> | null {
  if (!isObj(changes) || !isObj(changes.row)) return null;
  const side = (k: string): unknown => (isObj(changes[k]) ? (changes[k] as Record<string, unknown>).to : undefined);
  const inp = isObj(input) ? input : {};
  return { row: changes.row.to ?? changes.row.from ?? {}, rowId: side('rowId') ?? inp.rowId, tableId: side('tableId') ?? inp.tableId };
}

/** Masks the `row` (and `changedColumns`) diff of such a `changes` object: `hidden` keys leave both sides; `drop` removes the `row` key. */
export function maskChangesRow(changes: unknown, hidden: ReadonlySet<string>, drop: boolean): unknown {
  if (!isObj(changes) || !isObj(changes.row)) return changes;
  const strip = (v: unknown): unknown => (isObj(v) ? Object.fromEntries(Object.entries(v).filter(([k]) => !hidden.has(k))) : v);
  const rest = Object.fromEntries(Object.entries(changes).filter(([k]) => k !== 'row'));
  if (drop) return rest;
  const cc = isObj(changes.changedColumns) ? changes.changedColumns : null;
  const list = (v: unknown): unknown => (Array.isArray(v) ? v.filter((k) => !hidden.has(String(k))) : v);
  return {
    ...rest,
    row: { ...changes.row, ...(Object.hasOwn(changes.row, 'to') ? { to: strip(changes.row.to) } : {}), ...(Object.hasOwn(changes.row, 'from') ? { from: strip(changes.row.from) } : {}) },
    ...(cc ? { changedColumns: { ...cc, ...(Object.hasOwn(cc, 'to') ? { to: list(cc.to) } : {}), ...(Object.hasOwn(cc, 'from') ? { from: list(cc.from) } : {}) } } : {}),
  };
}
