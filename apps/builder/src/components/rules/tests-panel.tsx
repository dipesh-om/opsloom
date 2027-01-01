"use client";

// Tests: runs the rule's tests in the browser first, then on the server, and shows both side by side.
import * as React from "react";
import type { RuleDefinition, RuleTestsRunDTO } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { describeError } from "@/lib/errors";
import { useRunTests } from "@/lib/rules-api";
import { runTestsLocal, type Callee } from "./local-run";
import { useWorkspaceToday } from "./use-today";
import type { SaveStatus } from "./draft-state";
import { showValue } from "@wb/core/rules/explain-model";
import { sectionTitleClass } from "@wb/ui/lib/typography";

type Result = RuleTestsRunDTO["results"][number];

export function TestsPanel({ ruleId, def, callees, status = "saved" }: { ruleId: string; def: RuleDefinition; callees?: Callee[]; /** The server runs the saved draft: wait until the autosave is done; after a failed one only the browser run is made. */ status?: SaveStatus }) {
  const [local, setLocal] = React.useState<RuleTestsRunDTO | null>(null);
  const [server, setServer] = React.useState<RuleTestsRunDTO | null>(null);
  const [serverError, setServerError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const runTests = useRunTests(ruleId);
  const { today } = useWorkspaceToday();
  const seq = React.useRef(0);

  // Results belong to the definition they ran on: drop them (and any run in flight) when it changes.
  const [seenDef, setSeenDef] = React.useState(def);
  if (seenDef !== def) {
    setSeenDef(def);
    setLocal(null);
    setServer(null);
    setServerError(null);
    setBusy(false);
  }
  React.useEffect(() => {
    seq.current++;
  }, [def]);

  async function run() {
    const mine = ++seq.current;
    setBusy(true);
    setServer(null);
    setServerError(null);
    const l = await runTestsLocal(def, { callees, defaultAsOf: today });
    if (mine !== seq.current) return;
    setLocal(l);
    if (status !== "saved") {
      if (mine === seq.current) setBusy(false);
      return;
    }
    try {
      const s = await runTests.mutateAsync();
      if (mine === seq.current) setServer(s);
    } catch (e) {
      if (mine === seq.current) setServerError(describeError(e).title);
    }
    if (mine === seq.current) setBusy(false);
  }

  const rows = Math.max(local?.results.length ?? 0, server?.results.length ?? 0);
  const at = (r: RuleTestsRunDTO | null, i: number): Result | undefined => r?.results[i];
  return (
    <section data-testid="rule-tests" aria-label="Tests" className="space-y-2 rounded-md border p-3">
      <div className="flex items-center justify-between">
        <h3 className={sectionTitleClass}>Tests</h3>
        <Button size="sm" variant="outline" data-testid="rule-tests-run" disabled={busy || (status !== "saved" && status !== "error")} onClick={() => void run()}>
          {busy ? "Running..." : "Run tests"}
        </Button>
      </div>
      {status !== "saved" ? (
        <p data-testid="rule-tests-saving" className="text-xs text-muted-foreground">{status === "error" ? "Not saved, edit the rule to retry (the server run is skipped)" : "Saving…"}</p>
      ) : null}
      {local ? (
        <div className="space-y-1 text-xs">
          <p data-testid="rule-tests-summary" className="text-muted-foreground">
            Browser {local.passed} passed, {local.failed} failed
            {server ? ` · Server ${server.passed} passed, ${server.failed} failed` : serverError ? ` · Server unavailable: ${serverError}` : busy ? " · Server running..." : ""}
          </p>
          {rows === 0 ? <p className="text-muted-foreground">This rule has no tests yet.</p> : null}
          <ul className="space-y-0.5">
            {Array.from({ length: rows }, (_, i) => {
              const l = at(local, i);
              const s = at(server, i);
              return (
                <li key={i} data-testid="rule-test-result" data-local={l ? String(l.ok) : "none"} data-server={s ? String(s.ok) : "none"} className="flex items-baseline gap-2">
                  <span className="min-w-0 flex-1 truncate">{l?.name ?? s?.name}</span>
                  <Mark label="browser" r={l} />
                  <Mark label="server" r={s} />
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
    </section>
  );
}

function Mark({ label, r }: { label: string; r: Result | undefined }) {
  if (!r) return <span className="text-muted-foreground">{label}: -</span>;
  return (
    <span className={r.ok ? "text-success-foreground" : "text-destructive"} title={r.ok ? undefined : r.errors?.[0]?.message ?? showValue(r.value)}>
      {label}: {r.ok ? "pass" : "fail"}
    </span>
  );
}
