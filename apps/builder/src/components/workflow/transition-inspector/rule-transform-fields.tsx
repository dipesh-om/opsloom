"use client";

// A transition's rule transform (Track R Task 56): the rule (no code rules: a transform can't run one), follow or pin,
// where each declared input comes from, and the date the version is picked by. Inputs read a column of the row, a form
// input, a run variable, a fixed value or an expression; a linked row is refused by the server (`rule_input_unsupported`)
// and an actor, call or transform source written elsewhere is kept as it is. An input with no source is left out: the
// server does not read a same-name column for a transform.
import * as React from "react";
import type { ColumnDTO, RuleAsOf, RuleInputDecl, RuleInputMapping, RuleInputSource } from "@wb/types";
import { Field } from "@wb/ui/blocks/field";
import { Input } from "@wb/ui/components/input";
import { cn } from "@wb/ui/lib/utils";
import { FormulaField } from "../../rules/formula-field";
import { asOfColumns, typeText } from "../../rules/input-mapping.ts";
import { constInput, pinText } from "../../rules/rule-call.ts";
import { RulePicker, usePickedRule } from "../../rules/rule-picker";

const SELECT = "h-8 w-full rounded-md border bg-background px-2 text-sm disabled:opacity-60";

type SourceOption = { key: string; label: string };
export type RuleTransformSources = { columns: (SourceOption & { type: ColumnDTO["type"] })[]; inputs: SourceOption[]; run: SourceOption[] };
export type RuleTransformValue = { rule: string; pin: number | null; inputs: RuleInputMapping; asOf?: RuleAsOf };

const constText = (v: unknown): string => (typeof v === "string" ? v : JSON.stringify(v) ?? "");

/** The select value of a source: `col:km`, `in:city`, `run:limit`, `const`, `expr`, or `other` (kept). */
function sourceValue(s: RuleInputSource | RuleAsOf | null | undefined): string {
  if (!s) return "";
  if ("link" in s) return "other";
  if ("column" in s) return `col:${s.column}`;
  if ("input" in s) return `in:${s.input}`;
  if ("run" in s) return `run:${s.run}`;
  if ("const" in s) return "const";
  if ("expr" in s) return "expr";
  return "other";
}

function sourceOf(v: string): RuleInputSource | null {
  if (v.startsWith("col:")) return { column: v.slice(4) };
  if (v.startsWith("in:")) return { input: v.slice(3) };
  if (v.startsWith("run:")) return { run: v.slice(4) };
  return null;
}

function SourceOptions({ sources, columns, current }: { sources: RuleTransformSources; columns: RuleTransformSources["columns"]; current: string }) {
  const known = [...columns.map((c) => `col:${c.key}`), ...sources.inputs.map((c) => `in:${c.key}`), ...sources.run.map((c) => `run:${c.key}`)];
  return (
    <>
      {columns.length > 0 && (
        <optgroup label="Column of the row">
          {columns.map((c) => (
            <option key={c.key} value={`col:${c.key}`}>
              {c.label} ({c.key})
            </option>
          ))}
        </optgroup>
      )}
      {sources.inputs.length > 0 && (
        <optgroup label="Form input">
          {sources.inputs.map((c) => (
            <option key={c.key} value={`in:${c.key}`}>
              {c.label} (input.{c.key})
            </option>
          ))}
        </optgroup>
      )}
      {sources.run.length > 0 && (
        <optgroup label="Run variable">
          {sources.run.map((c) => (
            <option key={c.key} value={`run:${c.key}`}>
              {c.label}
            </option>
          ))}
        </optgroup>
      )}
      {/^(col|in|run):/.test(current) && !known.includes(current) && <option value={current}>{current.replace(/^col:/, "").replace(/^in:/, "input.").replace(/^run:/, "run.")}</option>}
    </>
  );
}

export function RuleTransformFields({
  id,
  value,
  onChange,
  sources,
  errors,
  disabled,
  onValidity,
}: {
  id: string;
  value: RuleTransformValue;
  onChange: (v: RuleTransformValue) => void;
  sources: RuleTransformSources;
  errors: Record<string, string>;
  disabled: boolean;
  /** false while an expression input does not parse (its edit is held back). */
  onValidity?: (valid: boolean) => void;
}) {
  const [badExprs, setBadExprs] = React.useState<Record<string, boolean>>({});
  const anyBad = Object.values(badExprs).some(Boolean);
  const report = React.useRef(onValidity);
  React.useEffect(() => {
    report.current = onValidity;
  });
  React.useEffect(() => {
    report.current?.(!anyBad);
  }, [anyBad]);
  // Remove (or any unmount) clears the flag, so a removed transform never leaves the tab blocked.
  React.useEffect(() => () => report.current?.(true), []);
  const picked = usePickedRule(value.rule, value.pin);
  const decls: Record<string, RuleInputDecl | null> = picked.inputs ? { ...picked.inputs } : {};
  // a mapped input the version no longer declares stays visible, so it can be removed
  for (const k of Object.keys(value.inputs)) if (!(k in decls)) decls[k] = null;
  const set = (name: string, src: RuleInputSource | null) => {
    const inputs = { ...value.inputs };
    if (src) inputs[name] = src;
    else delete inputs[name];
    onChange({ ...value, inputs });
  };
  const asOf = sourceValue(value.asOf);
  const dated = { ...sources, columns: asOfColumns(sources.columns) };
  return (
    <div className="space-y-3" data-testid="rule-transform">
      <Field label="Rule" error={errors.rule}>
        <RulePicker id={id} picked={picked} rule={value.rule} pin={value.pin} disabled={disabled} codeRules={false} onChange={(v) => onChange({ ...value, rule: v.rule, pin: v.pin, inputs: v.rule === value.rule ? value.inputs : {} })} />
      </Field>
      {value.rule && (
        <p className="text-xs text-muted-foreground" data-testid="rule-transform-summary">
          Runs {value.rule}, {pinText(value.pin, picked.rule?.inForce?.versionNo ?? null)}. Its output must be a record: each field is stored below.
        </p>
      )}
      {value.rule && (
        <Field label="Inputs" error={errors.inputs}>
          <div className="space-y-2">
            {Object.keys(decls).length === 0 && <p className="text-xs text-muted-foreground">{picked.version ? "This rule has no inputs." : "The inputs show once the rule has a published version."}</p>}
            {Object.entries(decls).map(([name, decl]) => (
              <InputLine key={name} id={`${id}-in-${name}`} name={name} decl={decl} known={picked.version !== null} source={Object.hasOwn(value.inputs, name) ? value.inputs[name]! : null} sources={sources} disabled={disabled} onChange={(src) => set(name, src)} onValidity={(ok) => setBadExprs((m) => (m[name] === !ok ? m : { ...m, [name]: !ok }))} />
            ))}
          </div>
        </Field>
      )}
      <Field label="Rules date" error={errors.asOf} help="The version in force on this date runs. Without one, today's.">
        <select
          id={`${id}-as-of`}
          aria-label="Rules date"
          className={SELECT}
          value={asOf}
          disabled={disabled}
          onChange={(e) => {
            const src = sourceOf(e.target.value) as RuleAsOf | null;
            const { asOf: _drop, ...rest } = value;
            void _drop;
            onChange(src ? { ...rest, asOf: src } : rest);
          }}
        >
          <option value="">Today</option>
          <SourceOptions sources={dated} columns={dated.columns} current={asOf} />
        </select>
      </Field>
    </div>
  );
}

function InputLine({
  id,
  name,
  decl,
  known,
  source,
  sources,
  onChange,
  disabled,
  onValidity,
}: {
  id: string;
  name: string;
  decl: RuleInputDecl | null;
  known: boolean;
  source: RuleInputSource | null;
  sources: RuleTransformSources;
  onChange: (s: RuleInputSource | null) => void;
  disabled: boolean;
  onValidity: (valid: boolean) => void;
}) {
  const selected = sourceValue(source);
  const [text, setText] = React.useState(() => (source && "const" in source ? constText(source.const) : ""));
  // an input that goes away (the rule changed) no longer holds the transform back
  const validity = React.useRef(onValidity);
  React.useEffect(() => {
    validity.current = onValidity;
  });
  React.useEffect(() => () => validity.current(true), []);
  const missing = decl !== null && decl.required && (decl.default === undefined || decl.default === null) && selected === "";
  return (
    <div className="grid grid-cols-[minmax(0,9rem)_minmax(0,1fr)] items-start gap-2" data-testid="rule-transform-input" data-input={name}>
      <label htmlFor={id} className="pt-1.5 text-sm">
        <span className="font-mono">{name}</span> <span className="text-xs text-muted-foreground">{decl ? `${typeText(decl.type)}${decl.required ? "" : ", optional"}` : "not declared"}</span>
      </label>
      <div className="space-y-1">
        <select
          id={id}
          className={cn(SELECT, missing && "border-destructive")}
          value={selected}
          disabled={disabled}
          aria-invalid={missing || undefined}
          onChange={(e) => {
            const v = e.target.value;
            if (v === "") onChange(null);
            else if (v === "const") onChange({ const: constInput(text) });
            else if (v === "expr") onChange({ expr: null as never });
            else if (v !== "other") onChange(sourceOf(v));
          }}
        >
          <option value="">Not set</option>
          <SourceOptions sources={sources} columns={sources.columns} current={selected} />
          <option value="const">A fixed value...</option>
          <option value="expr">An expression...</option>
          {selected === "other" && <option value="other">{source ? `${JSON.stringify(source)} (kept as it is)` : "Kept as it is"}</option>}
        </select>
        {selected === "const" && (
          <Input
            aria-label={`Value of ${name}`}
            className="h-8 font-mono text-sm"
            value={text}
            disabled={disabled}
            placeholder="15, true or text"
            onChange={(e) => {
              setText(e.target.value);
              onChange({ const: constInput(e.target.value) });
            }}
          />
        )}
        {selected === "expr" && source && "expr" in source && (
          <FormulaField id={`${id}-expr`} label={`Expression of ${name}`} value={source.expr} disabled={disabled} placeholder="row.km * 2" onValidity={onValidity} help="Reads row.*, input.*, run.context.* and may call a rule." onChange={(expr) => onChange({ expr: expr as never })} />
        )}
        {missing && <p className="text-xs text-destructive">Required: pick where its value comes from.</p>}
        {decl === null && known && <p className="text-xs text-muted-foreground">The rule&apos;s version does not declare this input: choose Not set to remove it.</p>}
      </div>
    </div>
  );
}
