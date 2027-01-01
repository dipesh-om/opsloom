"use client";

// The test cases of the draft: name, input, fixtures (they stand in for binding values) and the expected output (or
// `{"$error": "<code>"}`). "Run tests" runs every saved case on the server and shows pass or fail per case with what
// differed; "Run" on a case runs just that case with its fixtures. All server and function output is shown as text.
import * as React from "react";
import { CircleAlertIcon, CircleCheckIcon, Loader2Icon, PlayIcon, PlusIcon, Trash2Icon } from "lucide-react";
import type { FunctionTestCase, FunctionTestReport, RunFunctionResult } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { JsonField } from "../integrations/shared";
import { jsonText, newTestCase, reportSummary, withCase } from "./draft";

type CaseResult = FunctionTestReport["results"][number];

/** The shared JSON field with this panel's invalid count: it reports a boolean per field, the panel counts fields. */
function CaseJson({ onCount, ...rest }: Omit<React.ComponentProps<typeof JsonField>, "onInvalid"> & { onCount: (delta: 1 | -1) => void }) {
  const was = React.useRef(false);
  const report = React.useCallback(
    (invalid: boolean) => {
      if (was.current === invalid) return;
      was.current = invalid;
      onCount(invalid ? 1 : -1);
    },
    [onCount],
  );
  return (
    <div className="space-y-1">
      <p aria-hidden className="text-xs font-medium">{rest.label}</p>
      <JsonField {...rest} onInvalid={report} />
    </div>
  );
}

function Verdict({ result }: { result: CaseResult }) {
  const differs = result.diff !== undefined;
  return (
    <div data-testid="test-result" data-ok={result.ok} className="mt-2 space-y-1 rounded-md border p-2 text-xs">
      <p className={result.ok ? "flex items-center gap-1 font-medium text-success-foreground" : "flex items-center gap-1 font-medium text-destructive"}>
        {result.ok ? <CircleCheckIcon className="size-3.5" /> : <CircleAlertIcon className="size-3.5" />}
        {result.ok ? "Passed" : "Failed"}
        <span className="ml-1 font-normal text-muted-foreground">{Math.round(result.durationMs)} ms</span>
      </p>
      {!result.ok && result.error && (
        <p data-testid="test-error"><code className="font-mono">{result.error.code}</code>: {result.error.message}</p>
      )}
      {!result.ok && differs && (
        <div data-testid="test-diff">
          <p>Differs at <code className="font-mono">{result.diff === "" ? "the root" : result.diff}</code></p>
          <p className="mt-1 text-muted-foreground">Actual output</p>
          <pre className="overflow-x-auto rounded-sm bg-muted/40 p-2 font-mono">{jsonText(result.output) || "(nothing)"}</pre>
        </div>
      )}
      {!result.ok && !differs && !result.error && (
        <pre className="overflow-x-auto rounded-sm bg-muted/40 p-2 font-mono">{jsonText(result.output) || "(nothing)"}</pre>
      )}
    </div>
  );
}

function RunOutcome({ outcome }: { outcome: RunFunctionResult | { failure: string } }) {
  return (
    <div data-testid="run-result" className="mt-2 rounded-md border p-2 text-xs">
      {"failure" in outcome ? (
        <p className="text-destructive">{outcome.failure}</p>
      ) : outcome.ok ? (
        <>
          <p className="font-medium text-success-foreground">Ran in {Math.round(outcome.durationMs)} ms. Output:</p>
          <pre className="mt-1 overflow-x-auto rounded-sm bg-muted/40 p-2 font-mono">{jsonText(outcome.output) || "(nothing)"}</pre>
        </>
      ) : (
        <p className="text-destructive"><code className="font-mono">{outcome.error?.code}</code>: {outcome.error?.message}</p>
      )}
    </div>
  );
}

export type RunOutcomeState = RunFunctionResult | { failure: string };

export function TestsPanel({ tests, editable, canRun, busy, report, runs, onChange, onRunTests, onRunCase, onInvalid }: {
  tests: FunctionTestCase[];
  editable: boolean;
  /** Whether the person may run tests (`manage_functions`). */
  canRun: boolean;
  busy: boolean;
  report: FunctionTestReport | null;
  /** The last Run outcome by case index. */
  runs: Record<number, RunOutcomeState>;
  onChange: (tests: FunctionTestCase[]) => void;
  onRunTests: () => void;
  onRunCase: (index: number) => void;
  /** Whether some field holds JSON that is not valid (and so not part of the draft). */
  onInvalid?: (invalid: boolean) => void;
}) {
  const [bad, setBad] = React.useState(0);
  const count = React.useCallback((delta: 1 | -1) => setBad((n) => n + delta), []);
  React.useEffect(() => {
    onInvalid?.(bad > 0);
  }, [bad, onInvalid]);
  const resultFor = (t: FunctionTestCase, i: number): CaseResult | undefined => {
    const byIndex = report?.results[i];
    return byIndex && byIndex.name === t.name ? byIndex : report?.results.find((r) => r.name === t.name);
  };
  return (
    <div className="space-y-3" data-testid="tests-panel">
      <div className="flex items-center gap-3">
        {canRun && (
          <Button size="sm" variant="outline" disabled={busy || tests.length === 0} onClick={onRunTests}>
            <PlayIcon />
            Run tests
          </Button>
        )}
        {editable && (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => onChange([...tests, newTestCase(tests)])}>
            <PlusIcon />
            Add test
          </Button>
        )}
        {report && (
          <span data-testid="test-summary" data-ok={report.ok} className={report.ok ? "text-sm text-success-foreground" : "text-sm text-destructive"} role="status">
            {reportSummary(report.results)}
          </span>
        )}
      </div>
      {tests.length === 0 && <p className="text-sm text-muted-foreground">No tests yet. A function needs at least one passing test to be published.</p>}
      <ul className="space-y-3">
        {tests.map((t, i) => {
          const result = resultFor(t, i);
          const run = runs[i];
          return (
            <li key={i} data-testid="test-case" className="rounded-md border p-3">
              <div className="mb-2 flex items-center gap-2">
                <Input aria-label="Test name" className="h-8 max-w-xs" value={t.name} disabled={!editable} onChange={(e) => onChange(withCase(tests, i, { ...t, name: e.target.value }))} />
                {canRun && (
                  <Button size="xs" variant="outline" disabled={busy} onClick={() => onRunCase(i)}>
                    {busy ? <Loader2Icon className="animate-spin" /> : <PlayIcon />}
                    Run
                  </Button>
                )}
                {editable && (
                  <Button size="icon-sm" variant="ghost" aria-label={`Remove ${t.name}`} disabled={busy} onClick={() => onChange(withCase(tests, i, null))}>
                    <Trash2Icon />
                  </Button>
                )}
              </div>
              <div className="grid gap-3 md:grid-cols-3">
                <CaseJson onCount={count} required label="Input" value={t.input} rows={5} disabled={!editable} onCommit={(input) => onChange(withCase(tests, i, { ...t, input }))} />
                <CaseJson
                  onCount={count}
                  label="Fixtures"
                  rows={5}
                  value={t.fixtures}
                  disabled={!editable}
                  onCommit={(fixtures) => {
                    const { fixtures: _drop, ...rest } = t;
                    void _drop;
                    onChange(withCase(tests, i, fixtures == null ? rest : { ...rest, fixtures: fixtures as Record<string, unknown> }));
                  }}
                />
                <CaseJson onCount={count} required label="Expected output" value={t.expect} rows={5} disabled={!editable} onCommit={(expect) => onChange(withCase(tests, i, { ...t, expect }))} />
              </div>
              {result && <Verdict result={result} />}
              {run && <RunOutcome outcome={run} />}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
