// Pure sequencing rules of inline cell saves (no React, no network), pinned by unit tests: what a cell shows while its
// save is in flight or failed, who may settle it, and which row version a follow-up save starts from.
import type { RowDTO } from "@wb/types";
import type { CellError } from "./cell-save";

/** What one cell shows instead of the server's value while a save is in flight or has failed. */
export interface CellEntry {
  value: unknown;
  pending: boolean;
  error?: CellError;
}

export type CellEntries = ReadonlyMap<string, CellEntry>;

export const cellKey = (rowId: string, columnKey: string) => `${rowId}\u0000${columnKey}`;
/** The inverse of `cellKey`. */
export const splitCellKey = (key: string): [rowId: string, columnKey: string] => {
  const at = key.indexOf("\u0000");
  return [key.slice(0, at), key.slice(at + 1)];
};

/** A copy of `entries` with `key` set, or removed when `entry` is null. */
export function withEntry(entries: CellEntries, key: string, entry: CellEntry | null): CellEntries {
  const next = new Map(entries);
  if (entry) next.set(key, entry);
  else next.delete(key);
  return next;
}

/**
 * The outcome of a save (`entry`: the failure to show, or null when it succeeded) applies only when no newer save of
 * the same cell has started since: an older request finishing late must neither clear nor overwrite the newer one's
 * pending value. Returns `entries` itself (same object) when the outcome is stale.
 */
export function settleEntry(entries: CellEntries, key: string, isLatest: boolean, entry: CellEntry | null): CellEntries {
  return isLatest ? withEntry(entries, key, entry) : entries;
}

/** The row with the highest version among those given (ties keep the earlier argument); undefined when none. */
export function freshestRow(...rows: (RowDTO | undefined)[]): RowDTO | undefined {
  let best: RowDTO | undefined;
  for (const r of rows) if (r && (!best || r.version > best.version)) best = r;
  return best;
}

export type ConflictChoice = "reload" | "mine";
export type ConflictResolution =
  | { action: "none" }
  /** A conflict that did not say what the row is now: nothing to show or resend, just drop the marker. */
  | { action: "drop" }
  | { action: "reload"; current: RowDTO }
  | { action: "mine"; current: RowDTO; value: unknown };

/**
 * What a click on "Reload cell" / "Keep mine" does. Only a cell that is really waiting on a conflict acts (a second
 * click finds no conflict and does nothing). "Keep mine" resends `value` on the freshest version known: the one the
 * server reported, or a newer one that a refetch put in the cache meanwhile.
 */
export function resolveConflict(entry: CellEntry | undefined, choice: ConflictChoice, cached?: RowDTO): ConflictResolution {
  if (!entry || entry.error?.kind !== "conflict") return { action: "none" };
  const current = entry.error.current;
  if (!current) return { action: "drop" };
  // On a tie the server's answer wins: a refetch may have given the cached row this version with our pre-save cell value
  const freshest = freshestRow(current, cached)!;
  return choice === "reload" ? { action: "reload", current: freshest } : { action: "mine", current: freshest, value: entry.value };
}

/**
 * The `expectedVersion` of a save. `started` is the row version the cell's editor opened on: sending it makes a change
 * by someone else since then a conflict instead of a silent overwrite. It is not used when an earlier save of the same
 * row is still in flight (`queued`; that save bumps the version itself) or when the editor's version is not known.
 */
export function expectedVersionFor(started: number | undefined, queued: boolean, base: number): number {
  return started !== undefined && !queued ? Math.min(started, base) : base;
}

/** The version an editor opened on: the cached row's, else the one the caller displayed; undefined when neither is known. */
export const startVersionOf = (cached: number | undefined, shown: number | undefined): number | undefined => cached ?? shown;

/**
 * Our own save of `rowId` produced `version`: the open editors of that row's other cells start from it (they show our
 * own change, not someone else's). Only own saves call this, never a refetch, so a remote change still conflicts.
 */
export function raiseStarts(starts: Map<string, number>, rowId: string, version: number): void {
  for (const [key, started] of starts) if (splitCellKey(key)[0] === rowId && started < version) starts.set(key, version);
}
