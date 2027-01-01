"use client";

import type { AvailableTransitionDTO, ColumnDTO, RunSummaryDTO } from "@wb/types";
import { StatusPill } from "./status-cell";

/**
 * The move in words (spec D1): "This moves it from <state> to <state>". An action with no form has nothing else to say, so
 * its line opens as the question "Start WO-0069?" (D4).
 */
export function ActionMove({ run, transition, column, displayId, labelsPending = false }: { run: RunSummaryDTO; transition: AvailableTransitionDTO; column?: ColumnDTO; displayId?: string; /** The run is bound to a table whose columns (where the state labels live) are not here yet or failed to load: say nothing of the destination rather than show its raw key. */ labelsPending?: boolean }) {
  const from = run.state?.key ?? null;
  const to = transition.toState;
  const noForm = transition.formVersionId === null;
  return (
    <p className="flex flex-wrap items-center gap-1.5 text-sm">
      {noForm && (
        <em>
          {transition.name}
          {displayId ? ` ${displayId}` : ""}?
        </em>
      )}
      <span>This moves it from</span>
      {column ? <StatusPill column={column} state={from} /> : <span className="font-medium">{run.state?.name ?? "Not started"}</span>}
      {!labelsPending && (
        <>
          <span>to</span>
          {column ? <StatusPill column={column} state={to} /> : <span className="font-medium">{to}</span>}
        </>
      )}
    </p>
  );
}
