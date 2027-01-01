// Which workflow version's graph to draw for a run. `RunSummaryDTO` / `RunDetailDTO` do not name the version a run
// started on (02 §5), so this is best effort: the versions that could have run (published, then archived, newest
// first), and the first whose states include every state the run has been in. Pure.
import type { RunHistoryEntryDTO, WorkflowVersionDTO } from "@wb/types";

const MAX_CANDIDATES = 3;

export function graphCandidates<V extends Pick<WorkflowVersionDTO, "id" | "version" | "status">>(versions: readonly V[]): V[] {
  const published = versions.filter((x) => x.status === "published");
  const archived = versions.filter((x) => x.status === "archived").sort((a, b) => b.version - a.version);
  return [...published, ...archived].slice(0, MAX_CANDIDATES);
}

export type Needed = { states: Set<string>; transitions: Set<string> };

/** What a graph must contain to be the run's: every state it has been in and every transition it took. */
export function neededKeys(
  history: readonly Pick<RunHistoryEntryDTO, "kind" | "transitionKey" | "fromState" | "toState">[],
  current: { key: string; name?: string } | null,
): Needed {
  const states = new Set<string>();
  const transitions = new Set<string>();
  for (const h of history) {
    if (h.fromState) states.add(h.fromState.key);
    if (h.toState) states.add(h.toState.key);
    if (h.transitionKey && (h.kind === "transition" || h.kind === "timer" || h.kind === "step")) transitions.add(h.transitionKey);
  }
  if (current) states.add(current.key);
  return { states, transitions };
}

export type CandidateGraph = { versionId: string; version: number; stateKeys: readonly string[]; transitions: readonly { key: string; from: string; to: string }[] };
export type GraphChoice = { kind: "ok"; versionId: string; version: number } | { kind: "ambiguous" } | { kind: "none" };

const signature = (g: CandidateGraph) =>
  JSON.stringify([[...g.stateKeys].sort(), g.transitions.map((t) => `${t.key}:${t.from}>${t.to}`).sort()]);

/**
 * The graph to draw. Candidates that contain every needed state and transition are compared: if they are all the same
 * graph any one is right (the first, i.e. the published one); if they differ, which one ran is unknown and no graph is
 * drawn. Gap in 02: `RunSummaryDTO` has no `versionId`; with it this whole heuristic goes away.
 */
export function pickGraph(graphs: readonly CandidateGraph[], needed: Needed): GraphChoice {
  const fits = graphs.filter((g) => {
    const states = new Set(g.stateKeys);
    const keys = new Set(g.transitions.map((t) => t.key));
    return [...needed.states].every((k) => states.has(k)) && [...needed.transitions].every((k) => keys.has(k));
  });
  if (fits.length === 0) return { kind: "none" };
  if (new Set(fits.map(signature)).size > 1) return { kind: "ambiguous" };
  return { kind: "ok", versionId: fits[0].versionId, version: fits[0].version };
}

export const graphCaption = (version: number): string => `Drawn on version ${version} (the run's version isn't known)`;
