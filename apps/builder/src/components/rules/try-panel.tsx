"use client";

// Try: typed fields from the declared inputs and a date, run in the browser (with the server's run of the saved draft
// beside it), the value, and the trace tree. "Save as test" appends the current Try to the rule's tests.
import * as React from "react";
import type { RuleDefinition, RuleTest, RuleTryDTO } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { Label } from "@wb/ui/components/label";
import { describeError } from "@/lib/errors";
import { useTryRule } from "@/lib/rules-api";
import { appendTest, inputFieldsOf, nextTryName, parseInputs, runLocal, sameResult, type Callee } from "./local-run";
import { useWorkspaceToday } from "./use-today";
import { showValue } from "@wb/core/rules/explain-model";
import { TraceView } from "@wb/core/rules/trace-view";
import type { SaveStatus } from "./draft-state";
import { typeLabel } from "./definition-form";
import { sectionTitleClass } from "@wb/ui/lib/typography";

type Outcome = { input: Record<string, unknown>; asOf: string; local: RuleTryDTO; server: RuleTryDTO | { error: string } | null };

export function TryPanel({ ruleId, def, tests, editable, callees, status = "saved", onTestsChange }: { status?: SaveStatus; ruleId: string; def: RuleDefinition; tests: RuleTest[]; editable: boolean; callees?: Callee[]; onTestsChange: (tests: RuleTest[]) => void }) {
  const fields = React.useMemo(() => inputFieldsOf(def), [def]);
  const [texts, setTexts] = React.useState<Record<string, string>>({});
  const [asOf, setAsOf] = React.useState("");
  const { today: wsToday } = useWorkspaceToday();
  const [errors, setErrors] = React.useState<Record<string, string>>({});
  const [out, setOut] = React.useState<Outcome | null>(null);
  const [busy, setBusy] = React.useState(false);
  const tryRule = useTryRule(ruleId);
  const seq = React.useRef(0);

  // A new definition makes an old result stale: drop it (and any run in flight) so "Save as test" cannot store it.
  const [seenDef, setSeenDef] = React.useState(def);
  if (seenDef !== def) {
    setSeenDef(def);
    setOut(null);
    setBusy(false);
  }
  React.useEffect(() => {
    seq.current++;
  }, [def]);

  async function run() {
    const parsed = parseInputs(def, texts);
    if (!parsed.ok) {
      setErrors(parsed.errors);
      return;
    }
    setErrors({});
    const mine = ++seq.current;
    setBusy(true);
    const date = /^\d{4}-\d{2}-\d{2}$/.test(asOf) ? asOf : wsToday;
    // The server runs the saved draft: after a failed autosave only the local run is made.
    const [local, server] = await Promise.all([
      runLocal(def, parsed.input, date, { callees }),
      status !== "saved"
        ? Promise.resolve(null)
        : tryRule.mutateAsync({ input: parsed.input, asOf: date }).then(
            (r) => r as RuleTryDTO | { error: string },
            (e: unknown) => ({ error: describeError(e).title }),
          ),
    ]);
    if (mine !== seq.current) return;
    setBusy(false);
    setOut({ input: parsed.input, asOf: date, local, server });
  }

  function save() {
    if (!out) return;
    onTestsChange(appendTest(tests, nextTryName(tests), out.input, out.asOf, out.local.value, out.local.errors));
  }

  const server = out?.server && "trace" in out.server ? out.server : null;
  return (
    <section data-testid="rule-try" aria-label="Try" className="space-y-2 rounded-md border p-3">
      <h3 className={sectionTitleClass}>Try</h3>
      <div className="space-y-1.5">
        {fields.map((f) => (
          <div key={f.name} className="space-y-0.5">
            <Label htmlFor={`try-${f.name}`} className="text-xs">
              {f.name} <span className="font-normal text-muted-foreground">{typeLabel(f.type)}{f.required ? "" : ", optional"}</span>
            </Label>
            <Input
              id={`try-${f.name}`}
              data-testid={`rule-try-input-${f.name}`}
              className="h-8 text-xs"
              value={texts[f.name] ?? ""}
              placeholder={f.default !== undefined ? showValue(f.default) : undefined}
              aria-invalid={!!errors[f.name]}
              onChange={(e) => setTexts((t) => ({ ...t, [f.name]: e.target.value }))}
              onKeyDown={(e) => {
                if (e.key === "Enter") void run();
              }}
            />
            {errors[f.name] ? <p className="text-xs text-destructive">{errors[f.name]}</p> : null}
          </div>
        ))}
        <div className="space-y-0.5">
          <Label htmlFor="try-as-of" className="text-xs">Date</Label>
          <Input id="try-as-of" type="date" data-testid="rule-try-as-of" className="h-8 text-xs" value={asOf} placeholder={wsToday} onChange={(e) => setAsOf(e.target.value)} />
        </div>
      </div>
      <div className="flex gap-2">
        <Button size="sm" data-testid="rule-try-run" disabled={busy || (status !== "saved" && status !== "error")} onClick={() => void run()}>
          {busy ? "Running..." : "Run"}
        </Button>
        {status !== "saved" ? <span data-testid="rule-try-saving" className="self-center text-xs text-muted-foreground">{status === "error" ? "Not saved, edit the rule to retry (the server run is skipped)" : "Saving…"}</span> : null}
        {editable ? (
          <Button size="sm" variant="outline" data-testid="rule-test-save" disabled={!out} onClick={save}>
            Save as test
          </Button>
        ) : null}
      </div>
      {out ? (
        <div data-testid="rule-try-result" className="space-y-2 border-t pt-2">
          <p className="text-xs">
            Result <code data-testid="rule-try-value" className="font-mono text-sm font-medium">{out.local.errors.length > 0 ? "error" : showValue(out.local.value)}</code>
          </p>
          <TraceView trace={out.local.trace} />
          {server ? (
            <p data-testid="rule-try-server" data-same={sameResult(out.local, server)} className={sameResult(out.local, server) ? "text-xs text-success-foreground" : "text-xs text-destructive"}>
              {sameResult(out.local, server) ? "The server agrees." : `The server differs: ${out.server && "value" in out.server ? showValue(server.value) : ""}`}
            </p>
          ) : out.server && "error" in out.server ? (
            <p data-testid="rule-try-server" className="text-xs text-muted-foreground">Server run unavailable: {out.server.error}</p>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

