// Words and small decisions of the "Overdue at migration" queue. Pure (imported by `node --test`).

/** The first characters of an id: enough to tell two records apart in a label, short enough to read aloud. */
export const shortId = (id: string): string => id.slice(0, 8);

/** A filter option's label; an id the member cannot resolve to a name still gets a label of its own. */
export const optionLabel = (kind: "Workflow" | "Table", id: string, name: string | undefined): string => name ?? `${kind} ${shortId(id)}`;

/** What names a run when no workflow or table name is readable: distinct per run. */
export const heldRunLabel = (runId: string): string => `Held run ${shortId(runId)}`;

/** The accessible name of a row's restart button: the run's name plus the record and state, so rows that share a workflow differ. */
export const restartLabel = (name: string, rowId: string, stateKey: string): string => `Restart timers, ${name}, record ${shortId(rowId)}, ${stateKey}`;

/** The hint appended (visually hidden) to a row's link text, same purpose. */
export const recordHint = (rowId: string): string => `record ${shortId(rowId)}`;

export type RestartOutcome = { kind: "restarted" | "already" | "denied" | "failed"; message: string };

/** What a restart attempt came to. A 409 means the timers were already restarted (`not_overdue`); the server's own text is never shown. */
export function restartOutcome(error: unknown): RestartOutcome {
  const status = typeof error === "object" && error !== null && "status" in error ? (error as { status: unknown }).status : undefined;
  if (status === 409) return { kind: "already", message: "Already restarted. The list was refreshed." };
  if (status === 403) return { kind: "denied", message: "You don't have permission to restart timers." };
  return { kind: "failed", message: "The timers could not be restarted. Try again." };
}

/** The run to move focus to when `removed` leaves the list: the one after it, else the one before, else none (focus the list itself). */
export function focusAfterRemoval(ids: readonly string[], removed: string): string | null {
  const at = ids.indexOf(removed);
  if (at < 0) return null;
  return ids[at + 1] ?? ids[at - 1] ?? null;
}

/** The count line for the screen-reader live region. */
export function countAnnouncement(count: number, more: boolean): string {
  if (count === 0) return "No runs overdue";
  const n = `${count} ${count === 1 ? "run" : "runs"} overdue`;
  return more ? `${n}, more to load` : n;
}
