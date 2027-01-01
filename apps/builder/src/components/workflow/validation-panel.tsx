"use client";

import * as React from "react";
import { AlertTriangleIcon, CheckCircle2Icon, ChevronDownIcon, ChevronUpIcon, CircleXIcon } from "lucide-react";
import type { Problem, ValidationReport } from "@wb/types";
import { cn } from "@wb/ui/lib/utils";
import { describeProblem, gotoPlan, groupProblems, type GotoPlan } from "./problems";

/** The last `POST …/validate` report over the canvas (bottom-left). Errors block publishing. */
export function ValidationPanel({ report, emitters, onGoto }: { report: ValidationReport | null; emitters: Emitters; onGoto: (plan: GotoPlan) => void }) {
  const [open, setOpen] = React.useState(true);
  const bodyId = React.useId();
  const { errors, warnings } = groupProblems(report?.problems ?? []);
  const clean = errors.length === 0 && warnings.length === 0;
  const summary = errors.length
    ? `${errors.length} error${errors.length > 1 ? "s" : ""} block publishing`
    : warnings.length
      ? `No errors · ${warnings.length} warning${warnings.length > 1 ? "s" : ""}`
      : "No errors";
  // The live region exists before the first report, so the result of Validate is announced.
  const live = <p role="status" className="sr-only">{report ? summary : ""}</p>;
  // One fragment shape for both states, so the live region stays the same node when the first report arrives.
  return (
    <>
    {live}
    {report && <div
      data-testid="validation-panel"
      className="absolute bottom-3 left-14 z-10 w-[26rem] max-w-[calc(100%-5rem)] rounded-md border bg-background/95 text-xs shadow-md backdrop-blur"
    >
      <button type="button" aria-expanded={clean ? undefined : open} aria-controls={clean || !open ? undefined : bodyId} onClick={() => setOpen((o) => !o)} className="flex w-full items-center gap-2 px-3 py-2 text-left font-medium">
        {errors.length ? (
          <CircleXIcon aria-hidden className="size-3.5 text-destructive" />
        ) : clean ? (
          <CheckCircle2Icon aria-hidden className="size-3.5 text-success" />
        ) : (
          <AlertTriangleIcon aria-hidden className="size-3.5 text-warning" />
        )}
        <span className="flex-1">{summary}</span>
        {open ? <ChevronDownIcon aria-hidden className="size-3.5" /> : <ChevronUpIcon aria-hidden className="size-3.5" />}
      </button>
      {open && !clean && (
        <div id={bodyId} className="max-h-48 space-y-2 overflow-y-auto border-t px-3 py-2">
          <Group title="Errors" problems={errors} level="error" emitters={emitters} onGoto={onGoto} />
          <Group title="Warnings" problems={warnings} level="warning" emitters={emitters} onGoto={onGoto} />
        </div>
      )}
    </div>}
    </>
  );
}

type Emitters = Parameters<typeof gotoPlan>[1];

function Group({ title, problems, level, emitters, onGoto }: { title: string; problems: Problem[]; level: Problem["level"]; emitters: Emitters; onGoto: (plan: GotoPlan) => void }) {
  if (problems.length === 0) return null;
  return (
    <section aria-label={title}>
      <h3 className="mb-1 font-medium text-muted-foreground">{title}</h3>
      <ul className="space-y-1">
        {problems.map((p, n) => (
          <li key={n} data-testid={`problem-${level}`} className={cn("flex gap-1.5", level === "error" ? "text-destructive" : "text-warning-foreground")}>
            <span aria-hidden className="shrink-0">{level === "error" ? "✕" : "!"}</span>
            {(() => {
              const plan = gotoPlan(p.path, emitters);
              return plan ? (
                <button type="button" data-testid="problem-goto" onClick={() => onGoto(plan)} className="text-left underline underline-offset-2 hover:no-underline focus-visible:ring-[3px] focus-visible:ring-ring focus-visible:outline-none">
                  {describeProblem(p)}
                </button>
              ) : (
                <span>{describeProblem(p)}</span>
              );
            })()}
          </li>
        ))}
      </ul>
    </section>
  );
}
