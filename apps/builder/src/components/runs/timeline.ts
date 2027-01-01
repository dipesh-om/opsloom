// The run timeline: history entries in order, each with its pipeline steps in stage order. Also what the read-only
// canvas needs to mark the path a run took. Pure; the run detail renders the result.
import type { PipelineStage, PipelineStepResult, RunHistoryEntryDTO, RunStatus } from "@wb/types";

/** Pipeline stages in the order the engine runs them (02 §5 pipeline.ts). */
export const STAGE_ORDER: readonly PipelineStage[] = ["access", "input", "checks", "pre_calls", "transforms", "commit", "post_actions", "timers"];

export const STAGE_LABEL: Record<PipelineStage, string> = {
  access: "Access",
  input: "Input",
  checks: "Checks",
  pre_calls: "API checks",
  transforms: "Transforms",
  commit: "Commit",
  post_actions: "After actions",
  timers: "Timers",
};

const rank = (stage: PipelineStage): number => {
  const i = STAGE_ORDER.indexOf(stage);
  return i === -1 ? STAGE_ORDER.length : i;
};

/** Steps by stage; steps of one stage keep the order they came in. Never mutates its input. */
export function orderSteps(steps: readonly PipelineStepResult[]): PipelineStepResult[] {
  return steps.map((s, i) => ({ s, i })).sort((a, b) => rank(a.s.stage) - rank(b.s.stage) || a.i - b.i).map((x) => x.s);
}

export type StepsSummary = { passed: number; failed: number; warned: number; skipped: number; queued: number };

export function stepsSummary(steps: readonly PipelineStepResult[] | null | undefined): StepsSummary {
  const out: StepsSummary = { passed: 0, failed: 0, warned: 0, skipped: 0, queued: 0 };
  for (const s of steps ?? []) out[s.status] += 1;
  return out;
}

export type TimelineEntry = {
  id: string;
  kind: RunHistoryEntryDTO["kind"];
  title: string;
  /** `A → B`, `→ A` for a start, null when the state did not change. */
  movement: string | null;
  /** "You" for the caller, otherwise the actor's kind. */
  actor: string;
  actorId: string | null;
  transitionKey: string | null;
  note: string | null;
  createdAt: string;
  steps: PipelineStepResult[];
  summary: StepsSummary;
  failed: boolean;
  hasInput: boolean;
  hasChanges: boolean;
  input: unknown;
  changes: unknown;
};

const time = (iso: string): number => {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? 0 : t;
};

function titleOf(e: RunHistoryEntryDTO, names: Record<string, string>): string {
  const transition = e.transitionKey ? (names[e.transitionKey] ?? e.transitionKey) : null;
  switch (e.kind) {
    case "start":
      return "Started";
    case "transition":
      return transition ?? "Transition";
    case "step":
      return transition ?? "Step";
    case "assignment":
      return "Assigned";
    case "cancel":
      return "Cancelled";
    case "timer":
      return transition ? `Timer fired: ${transition}` : "Timer fired";
    case "signal":
      return "Signal received";
    case "migrated":
      return transition ? `Imported: ${transition}` : "Imported";
    case "timers_restarted":
      return "Timers restarted";
  }
}

function movementOf(e: RunHistoryEntryDTO): string | null {
  if (e.toState && e.fromState && e.fromState.key !== e.toState.key) return `${e.fromState.name} → ${e.toState.name}`;
  if (e.toState && !e.fromState) return `→ ${e.toState.name}`;
  return null;
}

const present = (v: unknown): boolean => v !== null && v !== undefined;

/** Oldest first (ties keep arrival order); a transition shows its name from the graph when given, else its key. */
export function buildTimeline(history: readonly RunHistoryEntryDTO[], opts: { transitionNames?: Record<string, string>; meUserId?: string } = {}): TimelineEntry[] {
  const names = opts.transitionNames ?? {};
  return history
    .map((e, i) => ({ e, i }))
    .sort((a, b) => time(a.e.createdAt) - time(b.e.createdAt) || a.i - b.i)
    .map(({ e }) => {
      const steps = orderSteps(e.steps ?? []);
      const summary = stepsSummary(steps);
      return {
        id: e.id,
        kind: e.kind,
        title: titleOf(e, names),
        movement: movementOf(e),
        actor: opts.meUserId && e.actorId === opts.meUserId ? "You" : e.actorKind,
        actorId: e.actorId,
        transitionKey: e.transitionKey,
        note: e.note,
        createdAt: e.createdAt,
        steps,
        summary,
        failed: summary.failed > 0,
        hasInput: present(e.input),
        hasChanges: present(e.changes),
        input: e.input,
        changes: e.changes,
      };
    });
}

export type RunOverlay = { current: string | null; status: RunStatus; visited: Set<string>; traversed: Set<string> };

/** What the canvas marks: states the run visited, transitions it took (by key) and the state it is in. */
export function runOverlay(history: readonly RunHistoryEntryDTO[], current: { key: string; name?: string } | null, status: RunStatus): RunOverlay {
  const visited = new Set<string>();
  const traversed = new Set<string>();
  for (const e of history) {
    if (e.fromState) visited.add(e.fromState.key);
    if (e.toState) visited.add(e.toState.key);
    if (e.transitionKey && (e.kind === "transition" || e.kind === "timer" || e.kind === "step")) traversed.add(e.transitionKey);
  }
  if (current) visited.add(current.key);
  return { current: current?.key ?? null, status, visited, traversed };
}
