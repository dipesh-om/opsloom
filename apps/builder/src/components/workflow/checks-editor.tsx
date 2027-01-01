"use client";

// The named-checks list shared by the transition inspector's Checks tab and the Start checks panel (binding dialog,
// workflows tab, standalone versions): cards for a rule or a function check, and the "Test checks" preview panel. A rule
// check is a condition (`NamedCheck.rule`, JSONLogic), written as rows or as a call of a published rule (Track R).
import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { PlusIcon, Trash2Icon } from "lucide-react";
import type { FunctionDetailDTO, CheckFailure, NamedCheck, RunFunctionResult } from "@wb/types";
import type { ConditionPath } from "@wb/ui/blocks/condition-editor";
import { Field } from "@wb/ui/blocks/field";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { Textarea } from "@wb/ui/components/textarea";
import { asPlatformError, describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import { callsRule } from "../rules/rule-call";
import { RuleConditionEditor } from "../rules/rule-condition";
import { checksFrom, fixturesFor, functionCheckFailure, functionRunPath, parseSample, previewChecks, type CheckDraft } from "./check-preview";
import { FunctionPicker } from "./function-picker";
import { sectionTitleClass } from "@wb/ui/lib/typography";

export type CheckRow = { uid: number; draft: CheckDraft };
let nextUid = 1;

const draftOf = (c: NamedCheck): CheckDraft => ({ key: c.key, label: c.label, message: c.message, severity: c.severity, rule: c.rule, function: c.function });
export const rowOfCheck = (c: NamedCheck): CheckRow => ({ uid: nextUid++, draft: draftOf(c) });

/** New checks get a key nobody else has. */
function freshKey(taken: string[]): string {
  let n = taken.length + 1;
  while (taken.includes(`check_${n}`)) n++;
  return `check_${n}`;
}

/** A blank blocking check with a fresh key. */
export const newCheckRow = (rows: CheckRow[], kind: "rule" | "function" = "rule"): CheckRow => ({
  uid: nextUid++,
  draft: { key: freshKey(rows.map((r) => r.draft.key)), label: "", message: "", severity: "block", ...(kind === "function" ? { function: { functionId: "", versionId: null, bindings: [] } } : {}) },
});

/** The rows as a valid `NamedCheck[]` (or per-position field errors). */
export const checksFromRows = (rows: CheckRow[]) => checksFrom(rows.map((r) => r.draft));

/** The valid checks among `rows`, for previews while other rows are still incomplete. */
export function validChecks(rows: CheckRow[]): NamedCheck[] {
  return rows.flatMap((r) => {
    const one = checksFrom([r.draft]);
    return one.ok ? one.value : [];
  });
}

/**
 * Cards for a list of named checks. Controlled: `onRows` gets every edit (the parent decides what is saved, and says
 * "Not saved" while `errorsAt` has messages). `extraErrors` are server messages per check key (definition problems).
 */
export function ChecksEditor({
  rows,
  onRows,
  errorsAt,
  extraErrors = {},
  paths,
  disabled,
  emptyText,
  addLabel = "Add check",
  hideAdd = false,
  showKind = false,
}: {
  rows: CheckRow[];
  onRows: (next: CheckRow[]) => void;
  errorsAt: (n: number) => Record<string, string>;
  extraErrors?: Record<string, string[]>;
  paths: { fields: ConditionPath[]; refs: ConditionPath[] };
  disabled: boolean;
  emptyText: string;
  addLabel?: string;
  /** The parent offers its own add control. */
  hideAdd?: boolean;
  /** Label each card with how it is checked (rule or function), for a list that mixes kinds. */
  showKind?: boolean;
}) {
  const { wsId } = useWorkspace();
  const patch = (n: number, p: Partial<CheckDraft>) => onRows(rows.map((r, m) => (m === n ? { ...r, draft: { ...r.draft, ...p } } : r)));
  return (
    <fieldset disabled={disabled} className="space-y-3">
      {rows.length === 0 && emptyText !== "" && <p className="text-xs text-muted-foreground">{emptyText}</p>}
      {rows.map(({ uid, draft: c }, n) => {
        const e = errorsAt(n);
        const isFn = c.function !== undefined;
        return (
          <div key={uid} data-testid="check-card" className="space-y-2 rounded-md border p-3">
            {showKind && (
              <p data-testid="check-kind" className="text-xs font-medium text-muted-foreground">
                {isFn ? "Function check" : "Rule check"}
              </p>
            )}
            <div className="grid grid-cols-2 gap-2">
              <Field label="Label" error={e.label}>
                <Input aria-label="Check label" value={c.label} onChange={(ev) => patch(n, { label: ev.target.value })} />
              </Field>
              <Field label="Key" error={e.key}>
                <Input aria-label="Check key" className="font-mono text-xs" value={c.key} onChange={(ev) => patch(n, { key: ev.target.value })} />
              </Field>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <Field label="When it fails">
                <Select value={c.severity} onValueChange={(v) => patch(n, { severity: v as CheckDraft["severity"] })}>
                  <SelectTrigger className="w-full" aria-label="Severity">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="block">Block the transition</SelectItem>
                    <SelectItem value="warn">Warn, allow to continue</SelectItem>
                  </SelectContent>
                </Select>
              </Field>
              <Field label="Checked by">
                <Select
                  value={isFn ? "function" : "rule"}
                  onValueChange={(v) => patch(n, v === "function" ? { rule: undefined, function: { functionId: "", versionId: null, bindings: [] } } : { function: undefined, rule: undefined })}
                >
                  <SelectTrigger className="w-full" aria-label="Checked by">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="rule">A condition or a rule</SelectItem>
                    <SelectItem value="function">A function</SelectItem>
                  </SelectContent>
                </Select>
              </Field>
            </div>
            {isFn ? (
              <Field label="Function" error={e.function} help="The version is pinned when the workflow is published. Bindings can't be edited here yet.">
                <FunctionPicker ws={wsId} disabled={disabled} value={c.function!.functionId === "" ? null : c.function!} onChange={(f) => patch(n, { function: f })} />
              </Field>
            ) : (
              <Field label="Passes when" error={e.rule} help="The check fails when this is not true. A rule's inputs read the same paths as the conditions.">
                <div data-testid="check-rule">
                  <RuleConditionEditor value={c.rule ?? null} onChange={(v) => patch(n, { rule: v ?? undefined })} fields={paths.fields} refs={paths.refs} disabled={disabled} emptyText="Add a condition." />
                </div>
              </Field>
            )}
            <Field label="Message" error={e.message}>
              <Input aria-label="Check message" value={c.message} onChange={(ev) => patch(n, { message: ev.target.value })} />
            </Field>
            {(extraErrors[c.key] ?? []).map((m) => (
              <p key={m} role="alert" data-testid="check-problem" className="text-xs text-destructive">
                {m}
              </p>
            ))}
            <div className="flex justify-end">
              <Button type="button" size="xs" variant="ghost" className="text-destructive hover:text-destructive" onClick={() => onRows(rows.filter((_, m) => m !== n))}>
                <Trash2Icon />
                Remove
              </Button>
            </div>
          </div>
        );
      })}
      {!hideAdd && (
        <Button type="button" size="sm" variant="outline" onClick={() => onRows([...rows, newCheckRow(rows)])}>
          <PlusIcon />
          {addLabel}
        </Button>
      )}
    </fieldset>
  );
}

const SAMPLE = '{\n  "row": {},\n  "run": {},\n  "input": {},\n  "actor": {},\n  "calls": {}\n}';
export const START_SAMPLE = '{\n  "row": {},\n  "input": {},\n  "actor": {}\n}';

/** Runs the checks against a sample. Rule checks are evaluated here; function checks through `POST /v1/workspaces/:ws/functions/run`. */
export function CheckTestPanel({ checks, initialSample = SAMPLE, note }: { checks: NamedCheck[]; initialSample?: string; note?: string }) {
  const platform = usePlatform();
  const { wsId } = useWorkspace();
  const queryClient = useQueryClient();
  const [text, setText] = React.useState(initialSample);
  const [outcome, setOutcome] = React.useState<{ failures: CheckFailure[]; notRun: string[]; ran: number } | { error: string } | null>(null);
  const [busy, setBusy] = React.useState(false);

  async function run() {
    const sample = parseSample(text);
    if (!sample.ok) return setOutcome({ error: sample.error });
    setBusy(true);
    // a check that calls a rule runs only on the server (the browser has no rules here)
    const failures = previewChecks(checks.filter((c) => !callsRule(c.rule)), sample.value);
    const notRun: string[] = checks.filter((c) => callsRule(c.rule)).map((c) => `Check "${c.label}" was not run: it calls a rule, which only the server runs.`);
    for (const c of checks.filter((x) => x.function)) {
      try {
        const ref = c.function!;
        let versionId = ref.versionId;
        if (!versionId) {
          const detail = await queryClient.fetchQuery({ queryKey: qk.functionDetail(ref.functionId), staleTime: 0, queryFn: () => platform.get<FunctionDetailDTO>(`/v1/functions/${ref.functionId}`) });
          versionId = detail.function.publishedVersionId ?? detail.draftVersionId;
        }
        if (!versionId) throw new Error("The function has no version yet");
        const result = await platform.post<RunFunctionResult>(functionRunPath(wsId), {
          versionId,
          bindings: ref.bindings,
          input: sample.value.input,
          fixtures: fixturesFor(ref.bindings, sample.value),
          context: "check",
        });
        const failure = functionCheckFailure(c, result);
        if (failure) failures.push(failure);
      } catch (e) {
        const err = asPlatformError(e);
        // Running with sample values needs manage_functions: that is a permission notice, not a failed check.
        if (err && err.status === 403) notRun.push(`Check "${c.label}" was not run: previewing a function check needs the Manage functions permission.`);
        else failures.push({ key: c.key, message: `Check "${c.label}" could not run: ${err ? describeError(e).title : e instanceof Error ? e.message : "unknown error"}`, severity: "block" });
      }
    }
    setBusy(false);
    setOutcome({ failures, notRun, ran: checks.length });
  }

  return (
    <section data-testid="check-test-panel" className="space-y-2 rounded-md border bg-muted/30 p-3">
      <h3 className={sectionTitleClass}>Test checks</h3>
      <p className="text-xs text-muted-foreground">Preview only — the server always re-runs checks</p>
      <Textarea aria-label="Sample JSON" className="font-mono text-xs" rows={6} value={text} onChange={(e) => setText(e.target.value)} />
      <p className="text-xs text-muted-foreground">{note ?? "Function checks get the sample as the value of their row, run, actor, calls and form bindings; lookups and queries read live data."}</p>
      <Button type="button" size="sm" variant="outline" onClick={() => void run()} disabled={busy}>
        Run checks
      </Button>
      {outcome && "error" in outcome && <p className="text-xs text-destructive">{outcome.error}</p>}
      {outcome && "failures" in outcome && (
        <>
          <ul data-testid="check-results" className="space-y-1 text-xs">
            {outcome.failures.length === 0 && outcome.notRun.length === 0 && (
              <li className="text-success-foreground">{outcome.ran === 0 ? "No checks to run." : "✓ All checks pass"}</li>
            )}
            {outcome.failures.map((f) => (
              <li key={f.key} className={f.severity === "block" ? "text-destructive" : "text-warning-foreground"}>
                {f.severity === "block" ? "✗" : "!"} {f.message}
              </li>
            ))}
          </ul>
          {outcome.notRun.map((m) => (
            <p key={m} data-testid="check-not-run" className="text-xs text-muted-foreground">
              {m}
            </p>
          ))}
        </>
      )}
    </section>
  );
}
