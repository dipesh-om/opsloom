import * as React from "react";
import type { RunHistoryEntryDTO } from "@wb/types";
import { timelineItems } from "@wb/core/runs/run-timeline";
import { RelativeTime } from "@/components/relative-time";
import { RESULT_ICON, RESULT_STYLE } from "@/components/record/post-result";
import { actorText } from "./run-text";

/** A run's history as a timeline of stages, each with its post-action results: the one list the run page and the record's workflow panel share. */
export function TimelineList({
  history,
  names,
  transitionNames,
  label,
  className = "space-y-3 border-l pl-4",
}: {
  history: readonly RunHistoryEntryDTO[];
  names: Map<string, string> | undefined;
  /** Transition key → name for the transitions still offered (else the key in words). */
  transitionNames?: ReadonlyMap<string, string>;
  label?: string;
  className?: string;
}) {
  return (
    <ol aria-label={label} className={className}>
      {timelineItems(history, transitionNames).map((e) => (
        <li key={e.id} data-testid="timeline-entry" className="relative text-sm">
          <span className="absolute top-1.5 -left-[21px] size-2 rounded-full bg-primary" />
          <span data-testid="timeline-title" className="font-medium">{e.title}</span>
          {e.toState && <span className="text-muted-foreground"> → {e.toState}</span>}
          <span className="text-xs text-muted-foreground"> · {actorText(e.actorKind, e.actorId ? names?.get(e.actorId) : undefined)} · <RelativeTime iso={e.createdAt} /></span>
          {e.note && <p className="text-muted-foreground">{e.note}</p>}
          {e.results.length > 0 && (
            <ul aria-label="Post actions" className="mt-0.5 space-y-0.5 text-xs">
              {e.results.map((r, i) => (
                <li key={i} data-testid="timeline-result" data-status={r.status} className={`flex items-start gap-1 ${RESULT_STYLE[r.status]}`}>
                  {React.createElement(RESULT_ICON[r.status], { className: "mt-px size-3 shrink-0", "aria-hidden": true })}
                  <span>{r.label}: {r.status}{r.message ? ` (${r.message})` : ""}</span>
                </li>
              ))}
            </ul>
          )}
        </li>
      ))}
    </ol>
  );
}
