"use client";

// A formula as text (`parseExpr`), for values that are expressions outside a rule: an effect value `{expr}`, a sync
// mapping's expression transform, a form's computed field. "Insert a rule" adds `rule("key", {input: input})` with the
// rule's declared inputs, to be edited in place (code rules are not offered: an expression can't call one). The text stays
// local while it does not parse; only a formula that parses reaches `onChange` (empty text is null).
import * as React from "react";
import { Textarea } from "@wb/ui/components/textarea";
import { cn } from "@wb/ui/lib/utils";
import { useRules } from "@/lib/rules-api";
import { parseFormula, textOfBody } from "./expression-text.ts";
import { ruleCallSnippet, ruleChoices } from "./rule-call.ts";
import { usePickedRule } from "./rule-picker";

const SELECT = "h-7 rounded-md border bg-background px-2 text-xs disabled:opacity-60";

export function FormulaField({
  id,
  label,
  value,
  onChange,
  onValidity,
  disabled,
  placeholder,
  help,
}: {
  id: string;
  /** The accessible name of the text. */
  label: string;
  value: unknown;
  onChange: (expr: unknown) => void;
  /** false while the text does not parse (its edit is held back). */
  onValidity?: (valid: boolean) => void;
  disabled?: boolean;
  placeholder?: string;
  help?: React.ReactNode;
}) {
  const [text, setText] = React.useState(() => textOfBody(value, {}));
  const [error, setError] = React.useState<string | null>(null);
  // re-sync when the value changes from elsewhere, never while it is what this text parses to
  const json = JSON.stringify(value ?? null);
  const [last, setLast] = React.useState(json);
  if (json !== last) {
    setLast(json);
    setText(textOfBody(value, {}));
    setError(null);
  }

  // the parent hears of every change in validity (also a re-sync that clears the error) and that this field is gone
  const report = React.useRef(onValidity);
  React.useEffect(() => {
    report.current = onValidity;
  });
  const valid = error === null;
  React.useEffect(() => {
    report.current?.(valid);
  }, [valid]);
  React.useEffect(() => () => report.current?.(true), []);

  const edit = (next: string) => {
    setText(next);
    const r = parseFormula(next, {});
    if (!r.ok) {
      setError(`Line ${r.marker.line}, column ${r.marker.column}: ${r.marker.message}`);
      return;
    }
    setError(null);
    setLast(JSON.stringify(r.expr ?? null));
    onChange(r.expr);
  };

  return (
    <div className="space-y-1" data-testid="formula-field">
      <Textarea
        id={id}
        aria-label={label}
        aria-invalid={error !== null || undefined}
        className={cn("min-h-14 font-mono text-sm", error && "border-destructive")}
        value={text}
        disabled={disabled}
        spellCheck={false}
        placeholder={placeholder}
        onChange={(e) => edit(e.target.value)}
      />
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error} (not applied)
        </p>
      ) : help ? (
        <p className="text-xs text-muted-foreground">{help}</p>
      ) : null}
      {!disabled ? <InsertRule id={`${id}-insert`} onInsert={(snippet) => edit(text.trim() === "" ? snippet : `${text} ${snippet}`)} /> : null}
    </div>
  );
}

/** A select of the rules an expression can call; picking one loads its declared inputs and inserts the call. */
export function InsertRule({ id, onInsert }: { id: string; onInsert: (snippet: string) => void }) {
  const rules = useRules();
  const list = Array.isArray(rules.data) ? rules.data : [];
  const [key, setKey] = React.useState("");
  const choices = ruleChoices(list, "", { codeRules: false });
  if (choices.length === 0) return null;
  return (
    <>
      <select id={id} aria-label="Insert a rule call" data-testid="formula-insert-rule" className={SELECT} value={key} disabled={key !== ""} onChange={(e) => setKey(e.target.value)}>
        <option value="">{key ? "Loading the rule..." : "Insert a rule..."}</option>
        {choices.map((r) => (
          <option key={r.id} value={r.key}>
            {r.name} ({r.key})
          </option>
        ))}
      </select>
      {key !== "" && <PendingInsert ruleKey={key} onInsert={onInsert} onDone={() => setKey("")} />}
    </>
  );
}

/** Waits for the picked rule's version, then inserts its call once (with no inputs when it has no published version). */
function PendingInsert({ ruleKey, onInsert, onDone }: { ruleKey: string; onInsert: (snippet: string) => void; onDone: () => void }) {
  const picked = usePickedRule(ruleKey, null);
  const settled = picked.version !== null || picked.detail.isError || (picked.detail.isSuccess && picked.versions.length === 0) || (picked.rules.isSuccess && !picked.rule);
  const latest = React.useRef({ onInsert, onDone });
  React.useEffect(() => {
    latest.current = { onInsert, onDone };
  });
  React.useEffect(() => {
    if (!settled) return;
    latest.current.onInsert(ruleCallSnippet(ruleKey, Object.keys(picked.inputs ?? {})));
    latest.current.onDone();
  }, [settled, ruleKey, picked.inputs]);
  return null;
}
