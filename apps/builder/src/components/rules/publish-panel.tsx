"use client";

// Publish: the checklist, the effective date (with its minimum), the impact summary and the server's refusals by code.
import * as React from "react";
import type { Problem, RuleDetailDTO, RuleImpactDTO, RuleTestsRunDTO } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { Label } from "@wb/ui/components/label";
import { describeError } from "@/lib/errors";
import { usePublish, useRunTests } from "@/lib/rules-api";
import { useWorkspace } from "@/lib/workspace";
import { minEffectiveFrom, publishReadiness } from "./publish-readiness";
import { publishErrorText } from "./rule-text.ts";
import { useWorkspaceToday } from "./use-today.ts";
import { sectionTitleClass } from "@wb/ui/lib/typography";

export function PublishPanel({
  detail,
  problems,
  testsCount,
  draftKey,
  canPublish,
  canRunTests,
  draftSaved,
  impact,
}: {
  detail: RuleDetailDTO;
  problems: Problem[];
  testsCount: number;
  /** Changes with every edit: a test run is only valid for the draft it ran on. */
  draftKey: string | number;
  canPublish: boolean;
  /** manage_rules and not archived: the test route needs it. */
  canRunTests: boolean;
  /** The save status is 'saved': the server tests and publishes the last saved draft. */
  draftSaved: boolean;
  impact: RuleImpactDTO | null;
}) {
  const { user } = useWorkspace();
  const rule = detail.rule;
  const publish = usePublish(rule.id);
  const runTests = useRunTests(rule.id);
  const [effectiveFrom, setEffectiveFrom] = React.useState<string | null>(null);
  const [run, setRun] = React.useState<{ key: string | number; report: RuleTestsRunDTO } | null>(null);
  const [runError, setRunError] = React.useState<string | null>(null);
  const [error, setError] = React.useState<ReturnType<typeof publishErrorText> | null>(null);
  const [done, setDone] = React.useState<number | null>(null);

  // The four-eyes setting; unknown (null) when the caller cannot read the workspace, then the server decides.
  const { ws, today } = useWorkspaceToday();
  const must = typeof ws.data?.settings?.rules?.publisherMustDiffer === "boolean" ? ws.data.settings.rules.publisherMustDiffer : ws.data ? false : null;

  const min = minEffectiveFrom(detail.versions, today);
  // Until the user picks a date it follows "today" in the workspace zone (the zone loads after the first render).
  const date = effectiveFrom ?? today;
  const report = run && run.key === draftKey ? run.report : null;
  const readiness = publishReadiness({
    hasDraft: detail.draft !== null,
    archived: rule.archivedAt !== null,
    draftSaved,
    canRunTests,
    problems,
    testsCount,
    testsRun: report ? { passed: report.passed, failed: report.failed } : null,
    effectiveFrom: date,
    minEffectiveFrom: min,
    publisherMustDiffer: must,
    lastEditorId: detail.draft?.editedBy ?? null,
    currentUserId: user?.id ?? null,
  });

  async function doRunTests() {
    setRunError(null);
    const key = draftKey;
    try {
      setRun({ key, report: await runTests.mutateAsync() });
    } catch (e) {
      setRunError(describeError(e).title);
    }
  }

  async function doPublish() {
    setError(null);
    setDone(null);
    try {
      const v = await publish.mutateAsync({ effectiveFrom: date });
      setDone(v.versionNo);
    } catch (e) {
      setError(publishErrorText(e));
    }
  }

  const blocked = !canPublish || rule.archivedAt !== null;
  return (
    <section data-testid="rule-publish-panel" aria-label="Publish" className="space-y-2 rounded-md border p-3">
      <h3 className={sectionTitleClass}>Publish</h3>
      <ul className="space-y-0.5 text-xs" data-testid="rule-readiness">
        {readiness.items.map((i) => (
          <li key={i.id} data-testid={`rule-ready-${i.id}`} data-status={i.status} className={i.status === "ok" ? "text-success-foreground" : i.status === "fail" ? "text-destructive" : "text-muted-foreground"}>
            {i.status === "ok" ? "Done" : i.status === "fail" ? "Blocked" : "To do"}: {i.label}
            {i.detail ? <span className="text-muted-foreground"> · {i.detail}</span> : null}
          </li>
        ))}
      </ul>
      <div className="flex items-center gap-2">
        <Button size="sm" variant="outline" disabled={!canRunTests || !draftSaved || runTests.isPending || detail.draft === null} onClick={() => void doRunTests()} data-testid="rule-publish-run-tests">
          {runTests.isPending ? "Running..." : "Run tests"}
        </Button>
        {runError ? <span role="alert" className="text-xs text-destructive">{runError}</span> : null}
      </div>
      <div className="space-y-1">
        <Label htmlFor="rule-effective-from" className="text-xs">Effective from</Label>
        <Input id="rule-effective-from" type="date" data-testid="rule-effective-from" className="h-8 text-xs" min={min ?? undefined} value={date} onChange={(e) => setEffectiveFrom(e.target.value)} />
        <p className="text-xs text-muted-foreground">{min ? `Earliest: ${min}` : "This is the first version; any date works."}</p>
      </div>
      <p data-testid="rule-publish-impact" className="text-xs text-muted-foreground">
        {impact ? `Impact: ${impact.rowsChanged} of ${impact.rowsEvaluated} rows change${typeof impact.totalChange === "number" ? `, total ${impact.totalChange}` : ""}.` : "Impact: not run."}
      </p>
      {!canPublish ? <p className="text-xs text-muted-foreground">You need the publish permission to publish.</p> : null}
      <Button size="sm" data-testid="rule-publish" disabled={blocked || !readiness.ready || publish.isPending} onClick={() => void doPublish()}>
        {publish.isPending ? "Publishing..." : "Publish"}
      </Button>
      {done !== null ? <p role="status" data-testid="rule-publish-done" className="text-xs text-success-foreground">Published as v{done}.</p> : null}
      {error ? (
        <div role="alert" data-testid="rule-publish-error" data-code={error.code} className="space-y-0.5 text-xs text-destructive">
          <p>{error.title} <code className="font-mono">({error.code})</code></p>
          {error.detail ? <p>{error.detail}</p> : null}
          {error.lines.length > 0 ? (
            <ul className="list-inside list-disc">
              {error.lines.map((l, i) => <li key={i}>{l}</li>)}
            </ul>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
