// How a bound workflow's states line up with its status column's options. Publish makes the options match the
// state keys; until then the canvas warns which options the column will gain and lose.
import type { ColumnDTO } from "@wb/types";

export type StatusSync = { inSync: boolean; missing: string[]; extra: string[] };

/** `missing` = state keys the column lacks; `extra` = options no state has. A standalone workflow (no column) is in sync. */
export function statusSync(states: { key: string }[], column: ColumnDTO | null): StatusSync {
  if (!column) return { inSync: true, missing: [], extra: [] };
  const options = new Set((column.options.choices ?? []).map((c) => c.value));
  const keys = new Set(states.map((s) => s.key));
  const missing = [...keys].filter((k) => !options.has(k));
  const extra = [...options].filter((o) => !keys.has(o));
  return { inSync: missing.length === 0 && extra.length === 0, missing, extra };
}

/** A state's color: its status column choice's, else its own; undefined when neither is set. */
export function choiceColor(stateKey: string, stateColor: string, column: ColumnDTO | null): string | undefined {
  return column?.options.choices?.find((c) => c.value === stateKey)?.color || stateColor || undefined;
}

/** What the publish confirmation says: which version new runs use, and the status options the column will lose. */
export function publishConfirmText(version: number, sync: StatusSync): string {
  const base = `New runs will use v${version}; runs already in progress stay on their version.`;
  return sync.extra.length > 0 ? `${base} The status column will lose these options: ${sync.extra.join(", ")}.` : base;
}
