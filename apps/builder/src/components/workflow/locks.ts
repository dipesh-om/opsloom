// State x column locks (spec §2.8.1 "state locks"): while a run is in a state, a column can be read-only or hidden
// for people acting on the row. Pure, so the grid and its tests share one definition. The workflow's locks are saved
// as one full replacement list (`PUT /v1/workflows/:id/state-locks`).
import type { SaveChannel } from "./save-queue";
import type { ColumnDTO, StateColumnLock, StateColumnLockInput } from "@wb/types";

export type LockLevel = "none" | "read" | "hidden";

/** The columns a lock can name: live, non-system columns other than the workflow's status column (the engine owns those). */
export const lockableColumns = (columns: ColumnDTO[]): ColumnDTO[] => columns.filter((c) => c.type !== "status" && !c.isSystem && !c.deletedAt);

/** `grid[stateKey][columnId]`: every state x lockable column, `none` unless a lock says otherwise. */
export function locksGrid(states: { key: string }[], columns: ColumnDTO[], locks: StateColumnLock[]): Record<string, Record<string, LockLevel>> {
  const cols = lockableColumns(columns);
  const grid: Record<string, Record<string, LockLevel>> = {};
  for (const s of states) grid[s.key] = Object.fromEntries(cols.map((c) => [c.id, "none" as LockLevel]));
  for (const l of locks) {
    const cell = grid[l.stateKey];
    if (cell && l.columnId in cell) cell[l.columnId] = l.level;
  }
  return grid;
}

/** The full replacement list after setting one cell: `none` removes its lock, every other lock is kept in order. */
export function setLock(locks: StateColumnLock[], stateKey: string, columnId: string, level: LockLevel): StateColumnLockInput[] {
  const rest = locks.map(({ stateKey: s, columnId: c, level: l }) => ({ stateKey: s, columnId: c, level: l }));
  const at = rest.findIndex((l) => l.stateKey === stateKey && l.columnId === columnId);
  if (level === "none") return at < 0 ? rest : rest.filter((_, i) => i !== at);
  if (at >= 0) return rest.map((l, i) => (i === at ? { ...l, level } : l));
  return [...rest, { stateKey, columnId, level }];
}

/** A replacement list as the locks it makes (the shape `GET .../access` returns), for the next edit to build on. */
export const toLocks = (workflowId: string, inputs: StateColumnLockInput[]): StateColumnLock[] => inputs.map((l) => ({ workflowId, ...l }));

/** How many locks each state holds (the canvas badge). */
export function lockCounts(locks: StateColumnLock[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const l of locks) counts[l.stateKey] = (counts[l.stateKey] ?? 0) + 1;
  return counts;
}

/**
 * The locks the grid can show (their state is on the canvas and their column is lockable), for the canvas badge.
 * `columns` null = the table has not loaded: states only. Never used to build the PUT list: that keeps every server lock.
 */
export function displayedLocks(locks: StateColumnLock[], states: { key: string }[], columns: ColumnDTO[] | null): StateColumnLock[] {
  const ids = columns ? new Set(lockableColumns(columns).map((c) => c.id)) : null;
  return locks.filter((l) => states.some((s) => s.key === l.stateKey) && (!ids || ids.has(l.columnId)));
}

const NO_LOCKS: StateColumnLock[] = [];

/**
 * The newest lock list an edit builds on: the one being saved, else (just after a save landed, before the refetch has
 * re-rendered) the one that landed, else the server's. The PUT replaces the whole list, so a stale base would drop an earlier edit.
 * Push the edit with the same `server` array as its basis.
 */
export const newestLocks = (workflowId: string, channel: Pick<SaveChannel<StateColumnLockInput[]>, "newest">, server: StateColumnLock[] | null): StateColumnLock[] =>
  toLocks(workflowId, channel.newest(server ?? NO_LOCKS));

/** What the state panel's locks section shows: nothing without `manage_access` (the server's list is not even read), else by whether the table has loaded. */
export function locksSection(canManage: boolean, bound: boolean, columns: ColumnDTO[] | null): "hidden" | "unbound" | "loading" | "ready" {
  if (!canManage) return "hidden";
  if (!bound) return "unbound";
  return columns === null ? "loading" : "ready";
}
