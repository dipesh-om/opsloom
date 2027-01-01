import { isObject } from '../../../common/is-object';

/**
 * (ACCESS-LOCK-HIDDEN-EVENT-RUNTIME-MASK) The event payload an invoker without the server-owned `copyHidden` mark may read: a copy without the columns a workflow state hides NOW.
 * An emitter with an EMPTY payloadMapping publishes `{ ...run.context, row }`, so a hidden column sits in `row.<key>` and, for the bound row's cells, as a top-level `<key>`;
 * both are dropped (the top level except the engine's own keys, `PAYLOAD_METADATA_KEYS`). A column an emitter's mapping copies under ANOTHER name is not found here (it is judged only when the invoker is saved). Returns the payload itself when
 * nothing is hidden.
 */
/** Keys the engine itself puts at the top of a payload: never dropped, even when a data column has the same name (a hidden column called `input` must not break the mapping or the correlation path). */
export const PAYLOAD_METADATA_KEYS: ReadonlySet<string> = new Set(['row', 'rowId', 'tableId', 'eventId', 'event', 'input', 'origin', 'changedColumns', 'scheduledFor', 'runId', 'id']);

export function maskEventPayload(payload: unknown, hidden: ReadonlySet<string>): unknown {
  if (hidden.size === 0 || !isObject(payload)) return payload;
  const out: Record<string, unknown> = { ...payload };
  for (const k of hidden) if (!PAYLOAD_METADATA_KEYS.has(k)) delete out[k];
  if (isObject(out.row)) {
    const row: Record<string, unknown> = { ...out.row };
    for (const k of hidden) delete row[k];
    out.row = row;
  }
  return out;
}
