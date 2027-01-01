import { renderText } from '@wb/forms/logic';
import { isObject } from '../../../common/is-object';
import { renderMapping } from '../templates';

/**
 * What a `notify` job carries so its handler can render the text again for ONE recipient (the one who may not read every column of the row):
 * the raw templates and a JSON snapshot of the root they were rendered over. `root` is `null` when the snapshot was too large (the handler then
 * fails closed for a recipient who cannot read some column).
 */
export interface NotifyRender {
  title: string | null;
  body: string | null;
  /** the emitter's `payloadMapping`: the payload is derived again per recipient, never patched */
  payloadMapping: Record<string, unknown>;
  /** the root BEFORE the payload was derived from it (`row`, `run`, `input`, ...); `null` when too large */
  root: Record<string, unknown> | null;
}

/** Characters of the serialised root a job may carry; above it the root is dropped, not truncated. */
export const NOTIFY_ROOT_MAX = 64_000;

export function notifyRender(title: unknown, body: unknown, payloadMapping: unknown, root: unknown): NotifyRender {
  let snap: Record<string, unknown> | null = null;
  try {
    const text = JSON.stringify(root);
    if (typeof text === 'string' && text.length <= NOTIFY_ROOT_MAX) snap = JSON.parse(text) as Record<string, unknown>;
  } catch {
    snap = null;
  }
  return { title: typeof title === 'string' ? title : null, body: typeof body === 'string' ? body : null, payloadMapping: isObject(payloadMapping) ? payloadMapping : {}, root: snap };
}

/** `render` as a job payload carries it, or null for a job queued before per-recipient rendering existed. */
export function readNotifyRender(v: unknown): NotifyRender | null {
  if (!isObject(v)) return null;
  return { title: typeof v.title === 'string' ? v.title : null, body: typeof v.body === 'string' ? v.body : null, payloadMapping: isObject(v.payloadMapping) ? v.payloadMapping : {}, root: isObject(v.root) ? v.root : null };
}

/**
 * The root for a recipient who cannot read the `hidden` columns, DERIVED again rather than patched. The row (`row`, and the snapshot of it in `run.context.row`)
 * loses the hidden cells. The parts whose content cannot be re-derived from the row (the rest of `run.context`, which transforms and invoker mappings wrote,
 * `input`, `effects`, `transforms`, `calls`) are blanked whole: a copy of a hidden cell under any key cannot be told from any other value. The payload is then
 * computed again from the emitter's own mapping over that root, so a mapping that copies a hidden cell (`k: $.row.secret`, an interpolated string) copies nothing.
 */
function deriveRoot(render: NotifyRender, hidden: ReadonlySet<string>): Record<string, unknown> {
  const base = structuredClone(render.root ?? {}) as Record<string, unknown>;
  const strip = (o: unknown): Record<string, unknown> | null => {
    if (!isObject(o)) return null;
    for (const k of hidden) delete o[k];
    return o;
  };
  const row = strip(base.row);
  const run = isObject(base.run) ? base.run : {};
  const ctxRow = isObject(run.context) ? strip(run.context.row) : null;
  // `correlationKey` is computed from a cell of the row (the workflow's correlation_path), so it is blanked with the rest of what the row's cells can be copied into
  base.run = { ...run, context: ctxRow ? { row: ctxRow } : {}, correlationKey: null };
  base.input = {};
  base.effects = {};
  base.transforms = {};
  base.calls = {};
  base.row = row;
  const root = base as { run: { context: Record<string, unknown> }; row: unknown };
  const payload = Object.keys(render.payloadMapping).length === 0 ? (row === null ? root.run.context : { ...root.run.context, row }) : renderMapping(render.payloadMapping, base);
  return { ...base, payload };
}

/** Title and body for a recipient who cannot read the `hidden` columns: rendered again over the snapshot with those cells removed (or the generic text, when there is none: no snapshot, or one too large to keep). */
export function renderWithout(render: NotifyRender | null, hidden: ReadonlySet<string>): { title: string; body: string | null } {
  if (render === null || render.root === null) return { title: 'A workflow notification', body: null };
  const root = deriveRoot(render, hidden);
  try {
    const title = render.title === null ? '' : renderText(render.title, root as never);
    return { title: title.trim() === '' ? 'A workflow notification' : title, body: render.body === null ? null : renderText(render.body, root as never) };
  } catch {
    return { title: 'A workflow notification', body: null };
  }
}
