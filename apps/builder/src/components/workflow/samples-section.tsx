"use client";

import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2Icon, PlayIcon, SaveIcon, Trash2Icon } from "lucide-react";
import type { WorkflowSample, WorkflowSampleRunResult } from "@wb/types";
import { Field } from "@wb/ui/blocks/field";
import { useConfirm } from "@wb/ui/blocks/confirm";
import { Button } from "@wb/ui/components/button";
import { Checkbox } from "@wb/ui/components/checkbox";
import { Input } from "@wb/ui/components/input";
import { sectionTitleClass } from "@wb/ui/lib/typography";
import { describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { STAGE_LABEL } from "./dry-run";
import { nameProblem, runOutcomeLabel, runSummary, sampleNotes, saveBody, type SampleSource } from "./samples";

export type { SampleSource };

const OUTCOME_CLASS = {
  pass: "bg-success-subtle text-success-foreground",
  fail: "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300",
  stale: "bg-warning-subtle text-warning-foreground",
  restricted: "bg-muted text-muted-foreground",
  skipped: "bg-muted text-muted-foreground",
} as const;

/** SP2-02: the workflow's saved samples inside the Test panel: save the dry run on screen, load one, delete one, run them all. Design rights only (the server refuses reads otherwise). */
export function SamplesSection({ workflowId, source, onLoad }: { workflowId: string; source: SampleSource | null; onLoad: (s: WorkflowSample) => void }) {
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const key = ["workflow-samples", workflowId] as const;
  const [name, setName] = React.useState("");
  const [touched, setTouched] = React.useState(false);
  const [recordCalls, setRecordCalls] = React.useState(true);
  const [results, setResults] = React.useState<WorkflowSampleRunResult[] | null>(null);
  const samples = useQuery({ queryKey: key, queryFn: () => platform.get<WorkflowSample[]>(`/v1/workflows/${workflowId}/samples`) });
  const problem = nameProblem(name);

  const save = useMutation({
    mutationFn: (s: SampleSource) => {
      return platform.post<WorkflowSample>(`/v1/workflows/${workflowId}/samples/from-dry-run`, saveBody({ ...s, name }, recordCalls));
    },
    onSuccess: () => {
      setName("");
      setTouched(false);
      return queryClient.invalidateQueries({ queryKey: key });
    },
  });
  const remove = useMutation({
    mutationFn: (id: string) => platform.del(`/v1/workflows/${workflowId}/samples/${id}`),
    onSuccess: () => {
      setResults(null);
      return queryClient.invalidateQueries({ queryKey: key });
    },
  });
  const runAll = useMutation({
    mutationFn: () => platform.post<WorkflowSampleRunResult[]>(`/v1/workflows/${workflowId}/samples/run`, {}),
    onSuccess: setResults,
  });
  const list = samples.data ?? [];
  const summary = results ? runSummary(results) : null;
  // Only the newest failure shows: starting any action clears the others' errors.
  const error = [save, remove, runAll].find((m) => m.isError)?.error;
  const clearErrors = () => [save, remove, runAll].forEach((m) => m.isError && m.reset());

  return (
    <section aria-label="Saved samples" data-testid="samples-section" className="space-y-3 border-t pt-4">
      <h3 className={sectionTitleClass}>Saved samples</h3>
      <Field label="Save this test as a sample" error={touched && problem ? problem : undefined} help={source ? "Stores the run's row, this input and your roles, and expects the result shown above." : "Run a test first, then save it."}>
        <div className="flex gap-2">
          <Input value={name} onChange={(e) => { setName(e.target.value); setTouched(true); }} placeholder="Sample name" maxLength={200} data-testid="sample-name" disabled={!source} />
          <Button variant="outline" disabled={!source || problem !== null || save.isPending} onClick={() => {
              if (!source) return;
              clearErrors();
              save.mutate(source);
            }} data-testid="sample-save">
            {save.isPending ? <Loader2Icon className="animate-spin" /> : <SaveIcon />}
            Save
          </Button>
        </div>
      </Field>
      <div className="flex items-start gap-2">
        <Checkbox id="sample-record-calls" checked={recordCalls} onCheckedChange={(v) => setRecordCalls(v === true)} disabled={!source} data-testid="sample-record-calls" />
        <label htmlFor="sample-record-calls" className="text-xs text-muted-foreground">
          Also record the answers of this move&apos;s API checks, so the sample runs without calling them. Checks that read a column you cannot see in full are not recorded.
        </label>
      </div>
      {error != null && (
        <p role="alert" data-testid="samples-error" className="text-sm text-destructive">
          {describeError(error).title}
        </p>
      )}
      {samples.isError ? (
        <p role="alert" className="text-sm text-destructive">
          {describeError(samples.error).title}
        </p>
      ) : list.length === 0 ? (
        <p className="text-xs text-muted-foreground" data-testid="samples-empty">
          {samples.isPending ? "Loading…" : "No samples yet."}
        </p>
      ) : (
        <ul className="space-y-2" data-testid="samples-list">
          {list.map((s) => (
            <li key={s.id} data-testid="sample-row" className="rounded-md border p-2">
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium">{s.name}</p>
                  <p className="text-xs text-muted-foreground">
                    <code className="font-mono">{s.transitionKey}</code>
                    {s.actor.roles.length > 0 && ` · as ${s.actor.roles.join(", ")}`}
                  </p>
                </div>
                <div className="flex shrink-0 gap-1">
                  <Button size="sm" variant="outline" onClick={() => onLoad(s)} data-testid="sample-load" aria-label={`Load sample ${s.name}`}>
                    Load
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={remove.isPending}
                    aria-label={`Delete sample ${s.name}`}
                    data-testid="sample-delete"
                    onClick={async () => {
                      if (await confirm({ title: `Delete sample "${s.name}"?`, description: "It can't be restored.", confirmLabel: "Delete", destructive: true })) {
                        clearErrors();
                        remove.mutate(s.id);
                      }
                    }}
                  >
                    <Trash2Icon />
                  </Button>
                </div>
              </div>
              {sampleNotes(s).map((n) => (
                <p key={n} className="mt-1 text-xs text-muted-foreground">
                  {n}
                </p>
              ))}
            </li>
          ))}
        </ul>
      )}
      <Button variant="outline" disabled={list.length === 0 || runAll.isPending} onClick={() => {
          clearErrors();
          runAll.mutate();
        }} data-testid="samples-run">
        {runAll.isPending ? <Loader2Icon className="animate-spin" /> : <PlayIcon />}
        Run all samples
      </Button>
      {results && summary && (
        <div role="status" data-testid="samples-results" data-ok={summary.ok} className="space-y-2">
          <p className="text-sm" data-testid="samples-summary">
            {summary.pass} of {summary.total} passed{summary.fail > 0 && `, ${summary.fail} failed`}
            {summary.other > 0 && `, ${summary.other} not run or out of date`}.
          </p>
          <ul className="space-y-2">
            {results.map((r) => (
              <li key={r.sampleId} data-testid="sample-result" data-outcome={r.outcome} className="rounded-md border p-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate text-sm font-medium">{r.name}</span>
                  <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${OUTCOME_CLASS[r.outcome]}`}>{runOutcomeLabel(r.outcome)}</span>
                </div>
                {r.stages.filter((s) => s.expected !== null || !s.ok).map((s) => (
                  <p key={s.stage} className="text-xs text-muted-foreground" data-ok={s.ok}>
                    {STAGE_LABEL[s.stage]}: {s.ok ? `${s.actual}` : `expected ${s.expected ?? "any"}, got ${s.actual}`}
                    {s.keys.length > 0 && ` (${s.keys.join(", ")})`}
                  </p>
                ))}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
