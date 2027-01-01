"use client";

import * as React from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { FlaskConicalIcon, Loader2Icon } from "lucide-react";
import type { AvailableTransitionDTO, Page, PipelineStepResult, RunSummaryDTO, TransitionRequest, TransitionResult } from "@wb/types";
import { Field } from "@wb/ui/blocks/field";
import { Button } from "@wb/ui/components/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from "@wb/ui/components/sheet";
import { Textarea } from "@wb/ui/components/textarea";
import { sectionTitleClass } from "@wb/ui/lib/typography";
import { describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { useWorkspace } from "@/lib/workspace";
import { SamplesSection } from "./samples-section";
import { dryRunOutcome, groupSteps, parseDryRunInput, STAGE_LABEL, stepLine } from "./dry-run";

const STATUS_LABEL = { passed: "Passed", failed: "Failed", warned: "Warning", skipped: "Not applied", queued: "Queued" } as const;
const STATUS_CLASS = {
  passed: "bg-success-subtle text-success-foreground",
  failed: "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300",
  warned: "bg-warning-subtle text-warning-foreground",
  skipped: "bg-muted text-muted-foreground",
  queued: "bg-muted text-muted-foreground",
} as const;

/**
 * SP2-01 Test panel: pick a run of this workflow, a move it could make, and the input; the server runs the whole pipeline as
 * you with `dryRun: true` and answers each stage. Nothing is committed; the run is audited as a dry run by the server.
 */
/** A replay (SP2-03): the run, move and input of a past move, filled in when the panel mounts. `runLabel` names the run before the list loads. */
export type DryRunInitial = { runId: string; runLabel: string; key: string; input: unknown; /** the history entry replayed: the server judges the move from that entry's state, so the run may have ended */ replayOf?: string };

export function DryRunPanel({ workflowId, canDesign, open, onOpenChange, initial, presetKey, onResult }: { workflowId: string; canDesign: boolean; open: boolean; onOpenChange: (open: boolean) => void; initial?: DryRunInitial; presetKey?: string; onResult?: (r: { key: string; steps: PipelineStepResult[] } | null) => void }) {
  const platform = usePlatform();
  const { wsId } = useWorkspace();
  const [runId, setRunId] = React.useState(initial?.runId ?? "");
  const [key, setKey] = React.useState(initial?.key ?? "");
  const [text, setText] = React.useState(() => (initial?.input != null && typeof initial.input === "object" ? JSON.stringify(initial.input, null, 2) : "{}"));
  const [done, setDone] = React.useState<{ runId: string; key: string; text: string; result: TransitionResult } | null>(null);
  // Opened from a transition ("Test this move"): that move is chosen, and stays chosen when a run is picked.
  const [seenOpen, setSeenOpen] = React.useState(false);
  if (open !== seenOpen) {
    setSeenOpen(open);
    if (open && presetKey && !initial) setKey(presetKey);
  }
  // A result is shown only for the run, move and input it was made with; an answer that lands after a change is dropped.
  const result = done && done.runId === runId && done.key === key && done.text === text ? done.result : null;

  const runs = useQuery({
    queryKey: ["dry-run-runs", wsId, workflowId],
    enabled: open,
    queryFn: () => platform.get<Page<RunSummaryDTO>>(`/v1/workspaces/${wsId}/runs`, { workflow: workflowId, status: "running", limit: 50 }),
  });
  const moves = useQuery({
    queryKey: ["dry-run-moves", runId],
    enabled: open && runId !== "",
    queryFn: () => platform.get<AvailableTransitionDTO[]>(`/v1/runs/${runId}/available-transitions`),
  });
  const parsed = parseDryRunInput(text);
  const run = useMutation({
    mutationFn: (body: TransitionRequest) => platform.post<TransitionResult>(`/v1/runs/${runId}/transitions/${encodeURIComponent(key)}`, body),
    onSuccess: (r, _body, ctx) => {
      setDone({ ...ctx, result: r });
      onResult?.({ key: ctx.key, steps: r.steps });
    },
    onMutate: () => {
      onResult?.(null);
      return { runId, key, text };
    },
    onError: () => setDone(null),
  });
  // a replay stays a replay only for the run and move it was opened on
  const replayOf = initial?.replayOf && runId === initial.runId && key === initial.key ? initial.replayOf : undefined;
  const offered = replayOf !== undefined || (moves.data ?? []).some((m) => m.key === key);
  const canRun = runId !== "" && key !== "" && offered && parsed.ok && !run.isPending;
  const outcome = result ? dryRunOutcome(result.steps) : null;
  const committed = result?.committed === true;
  const items = runs.data?.items ?? [];
  const picked = items.find((r) => r.id === runId);

  return (
    <Sheet
      open={open}
      onOpenChange={(o) => {
        if (!o) {
          setRunId("");
          setKey("");
          setText("{}");
          setDone(null);
          run.reset();
        }
        onOpenChange(o);
      }}
    >
      <SheetContent className="w-full overflow-y-auto sm:max-w-lg" data-testid="dry-run-panel">
        <SheetHeader>
          <SheetTitle>Test a move</SheetTitle>
          <SheetDescription>Runs every stage as you without saving anything. Effects and after-the-move actions are listed, never applied.</SheetDescription>
        </SheetHeader>
        <div className="space-y-4 px-4">
          <Field label="Run" help={runs.isSuccess && items.length === 0 ? "No running run of this workflow. Start one from the Runs page." : undefined}>
            <Select
              value={runId}
              onValueChange={(v) => {
                setRunId(v);
                if (key !== presetKey) setKey("");
                setDone(null);
              }}
            >
              <SelectTrigger className="w-full" aria-label="Run" data-testid="dry-run-run">
                <SelectValue placeholder={runs.isPending ? "Loading…" : "Pick a run"}>
                  {runId !== "" ? (picked ? `#${picked.runNo} · ${picked.state?.name ?? "no state"}` : (initial?.runLabel ?? runId)) : undefined}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                {items.map((r) => (
                  <SelectItem key={r.id} value={r.id}>
                    #{r.runNo} · {r.state?.name ?? r.state?.key ?? "no state"}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <Field label="Move" help={moves.isSuccess && (moves.data ?? []).length === 0 ? "You can't make any move from this run's state." : runId === "" && key !== "" ? "Pick a run to test this move." : moves.isSuccess && key !== "" && !(moves.data ?? []).some((m) => m.key === key) ? "This run's state doesn't offer that move. Pick another run." : undefined}>
            <Select value={key} onValueChange={(v) => { setKey(v); setDone(null); }} disabled={runId === ""}>
              <SelectTrigger className="w-full" aria-label="Move" data-testid="dry-run-move">
                <SelectValue placeholder="Pick a move">{key !== "" ? ((moves.data ?? []).find((m) => m.key === key)?.name ?? key) : undefined}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                {(moves.data ?? []).map((m) => (
                  <SelectItem key={m.key} value={m.key}>
                    {m.name} → {m.toState}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <Field label="Input (JSON)" error={parsed.ok ? undefined : parsed.error}>
            <Textarea value={text} onChange={(e) => setText(e.target.value)} rows={5} className="font-mono text-xs" data-testid="dry-run-input" spellCheck={false} />
          </Field>
          {run.isError && (
            <p role="alert" data-testid="dry-run-error" className="text-sm text-destructive">
              {describeError(run.error).title}
            </p>
          )}
          {result && outcome && (
            <section aria-label="Dry run result" role="status" data-testid="dry-run-result" className="space-y-3">
              <h3 className={sectionTitleClass}>Result</h3>
              <p data-testid="dry-run-outcome" data-kind={outcome.kind} className="text-sm">
                {committed && "The server committed this move, which a dry run must never do. Check the run."}
                {!committed && outcome.kind === "ok" && "Would commit. Nothing was saved."}
                {outcome.kind === "empty" && "The server reported no stages."}
                {outcome.kind === "blocked" && `Would be refused at ${STAGE_LABEL[outcome.stage]}${outcome.key ? ` (${outcome.key})` : ""}${outcome.message ? `: ${outcome.message}` : ""}. Nothing was saved.`}
              </p>
              <ol className="space-y-2">
                {groupSteps(result.steps).map((g) => (
                  <li key={g.stage} data-testid={`dry-run-stage-${g.stage}`} data-status={g.status} className="rounded-md border p-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-medium">{STAGE_LABEL[g.stage]}</span>
                      <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${STATUS_CLASS[g.status]}`}>{STATUS_LABEL[g.status]}</span>
                    </div>
                    <ul className="mt-1 space-y-1">
                      {g.steps.map((s, i) => (
                        <li key={`${s.key ?? ""}-${i}`} className="text-xs text-muted-foreground" data-testid="dry-run-step" data-status={s.status}>
                          {stepLine(s)}
                          {s.planned && (
                            <span className="block font-mono">
                              would {s.planned.target}
                              {s.planned.operation ? ` ${s.planned.operation}` : ""} on {s.planned.emitOn}
                              {s.planned.inputs ? ` ${JSON.stringify(s.planned.inputs)}` : ""}
                            </span>
                          )}
                        </li>
                      ))}
                    </ul>
                  </li>
                ))}
              </ol>
              {result.warnings.length > 0 && (
                <ul className="text-xs text-warning-foreground">
                  {result.warnings.map((w) => (
                    <li key={`${w.key}-${w.message}`}>
                      {w.key}: {w.message}
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}
          {canDesign && (
            <SamplesSection
              workflowId={workflowId}
              source={result && outcome && outcome.kind !== "empty" && !committed && parsed.ok && done ? { runId: done.runId, key: done.key, input: parsed.value, steps: result.steps } : null}
              onLoad={(sm) => {
                setKey(sm.transitionKey);
                setText(JSON.stringify(sm.input, null, 2));
                setDone(null);
              }}
            />
          )}
        </div>
        <SheetFooter>
          <Button
            disabled={!canRun}
            data-testid="dry-run-go"
            onClick={() => {
              if (parsed.ok) run.mutate({ input: parsed.value, dryRun: true, ...(replayOf ? { replayOf } : {}) });
            }}
          >
            {run.isPending ? <Loader2Icon className="animate-spin" /> : <FlaskConicalIcon />}
            Run test
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
