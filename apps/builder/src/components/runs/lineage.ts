// A run's place in a chain of runs (an emitter or invoker starting the next run). Pure.
import type { RunDetailDTO } from "@wb/types";

export type LineageView = {
  isRoot: boolean;
  parentRunId: string | null;
  /** Only when it is another run than this one and than the parent. */
  rootRunId: string | null;
  depth: number;
  label: string;
};

const levels = (n: number) => `${n} level${n === 1 ? "" : "s"} deep`;

export function describeLineage(runId: string, l: RunDetailDTO["lineage"]): LineageView {
  const parentRunId = l.parentRunId;
  const root = l.rootRunId && l.rootRunId !== runId && l.rootRunId !== parentRunId ? l.rootRunId : null;
  const isRoot = parentRunId === null;
  return {
    isRoot,
    parentRunId,
    rootRunId: root,
    depth: l.depth,
    label: isRoot ? "Started directly" : `Started by another run, ${levels(l.depth)}`,
  };
}

/** `startedBy` is a user id, or null for the system, an emitter or an initiator. */
export function startedByLabel(startedBy: string | null, meUserId: string, name?: string | null): string {
  if (startedBy === null) return "System, an emitter or an initiator";
  if (startedBy === meUserId) return "You";
  return name ? name : `A member (${startedBy.slice(0, 8)})`;
}
