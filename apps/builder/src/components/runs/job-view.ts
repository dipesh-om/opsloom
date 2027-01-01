// The run page's debugger helpers (SP2-03): where a job came from, a connector outcome as one line, and whether a past move
// can be replayed as a dry run. Pure; facts only, never a payload or an upstream error text.
import type { RunJobDTO } from "@wb/types";

const EMIT: Record<string, string> = { run_completed: "When the run completed", run_failed: "When the run failed" };

export function jobOrigin(j: Pick<RunJobDTO, "transitionKey" | "stateKey" | "emitOn">): string | null {
  if (j.transitionKey) return `After move ${j.transitionKey}`;
  if (j.emitOn === "state_enter" && j.stateKey) return `On entering ${j.stateKey}`;
  if (j.emitOn === "state_exit" && j.stateKey) return `On leaving ${j.stateKey}`;
  return j.emitOn ? (EMIT[j.emitOn] ?? null) : null;
}

export function connectorLine(c: NonNullable<RunJobDTO["connectorCall"]>): string {
  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
  const status = c.outcome === "ok" ? `ok${c.httpStatus ? ` (HTTP ${c.httpStatus})` : ""}` : `failed${c.errorClass ? ` (${c.errorClass})` : ""}`;
  const parts = [`${c.operation}: ${status}`, plural(c.calls, "call")];
  if (c.failedCalls > 0) parts.push(`${c.failedCalls} failed`);
  if (c.durationMs !== null) parts.push(`${c.durationMs} ms`);
  return parts.join(", ");
}

/** Why a past move can't be replayed as a dry run, or null when it can: the server judges it from the entry's own state (`replayOf`), so the run's state or end does not matter. */
export function replayHint(entryId: string | null): string | null {
  return entryId ? null : "This move has no record to replay.";
}
