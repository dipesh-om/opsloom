"use client";

// A condition that is either rows (`ConditionEditor`) or one rule call (`{"rule": [key, {input: expr}, {version}?]}`):
// sync filters, checks, effect and emitter conditions, start conditions and form logic. Each input of the call reads a
// path the condition editor offers, a fixed value, or keeps an expression written elsewhere (the JSON). Code rules are not
// offered (an expression can't call one). Transition access conditions keep the plain `ConditionEditor`: they may not call
// rules (422 "Access conditions cannot call rules").
import * as React from "react";
import type { RuleInputDecl } from "@wb/types";
import { ConditionEditor, type ConditionPath, type ConditionPreset } from "@wb/ui/blocks/condition-editor";
import { useConfirm } from "@wb/ui/blocks/confirm";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { cn } from "@wb/ui/lib/utils";
import { typeText } from "./input-mapping.ts";
import { callInputKind, constInput, pinText, ruleCallExpr, ruleCallOf, type RuleCall } from "./rule-call.ts";
import { RulePicker, usePickedRule } from "./rule-picker";
import { resyncMode, type ConditionMode } from "./rule-condition-model.ts";
import { sectionTitleClass } from "@wb/ui/lib/typography";

const SELECT = "h-8 w-full rounded-md border bg-background px-2 text-sm disabled:opacity-60";

type Props = {
  value: unknown;
  onChange: (value: unknown | null) => void;
  fields: ConditionPath[];
  refs?: ConditionPath[];
  allowCustomPath?: boolean;
  presets?: ConditionPreset[];
  disabled?: boolean;
  emptyText?: string;
  className?: string;
};

/** `ConditionEditor` with a "A rule" mode. A value that is exactly one rule call opens in that mode. */
export function RuleConditionEditor(props: Props) {
  const id = React.useId();
  const confirm = useConfirm();
  const call = ruleCallOf(props.value);
  const [chosen, setMode] = React.useState<ConditionMode>(call ? "rule" : "rows");
  // the mode follows the value (a reload, a preset, the JSON, another field's condition): a call shows the call, other
  // non-empty content shows rows; an empty value keeps the chosen mode
  const mode = resyncMode(chosen, props.value);
  if (mode !== chosen) setMode(mode);
  const empty = props.value === null || props.value === undefined;

  async function switchTo(next: ConditionMode) {
    if (next === mode) return;
    if (!empty && !(await confirm({ title: "Replace the condition?", description: next === "rule" ? "Calling a rule replaces the condition rows." : "Writing rows replaces the rule call.", confirmLabel: "Replace" }))) return;
    setMode(next);
    if (!empty) props.onChange(null);
  }

  return (
    <div className={cn("space-y-2", props.className)} data-testid="rule-condition">
      <div role="radiogroup" aria-label="Condition written as" className="flex gap-1">
        {(["rows", "rule"] as const).map((m) => (
          <Button key={m} type="button" size="xs" role="radio" aria-checked={mode === m} variant={mode === m ? "secondary" : "ghost"} disabled={props.disabled} data-testid={`condition-mode-${m}`} onClick={() => void switchTo(m)}>
            {m === "rows" ? "Conditions" : "A rule"}
          </Button>
        ))}
      </div>
      {mode === "rule" ? (
        <RuleCallFields
          id={id}
          call={call ?? { key: "", inputs: {}, pin: null }}
          paths={[...props.fields, ...(props.refs ?? []).filter((r) => !props.fields.some((f) => f.path === r.path))]}
          disabled={props.disabled}
          expect="boolean"
          onChange={(c) => props.onChange(ruleCallExpr(c))}
        />
      ) : (
        <ConditionEditor {...props} />
      )}
    </div>
  );
}

/**
 * One rule call: the rule (no code rules), follow or pin, and where each declared input comes from. `expect` warns when
 * the rule's output is not that type (a condition passes when the value is truthy).
 */
function RuleCallFields({
  id,
  call,
  onChange,
  paths,
  disabled,
  expect,
}: {
  id: string;
  call: RuleCall;
  onChange: (c: RuleCall) => void;
  paths: ConditionPath[];
  disabled?: boolean;
  expect?: "boolean";
}) {
  const picked = usePickedRule(call.key, call.pin);
  const decls: Record<string, RuleInputDecl | null> = picked.inputs ? { ...picked.inputs } : Object.fromEntries(Object.keys(call.inputs).map((k) => [k, null]));
  // an input the call maps that the version no longer declares stays visible, so it can be removed
  for (const k of Object.keys(call.inputs)) if (!(k in decls)) decls[k] = null;
  const output = picked.version?.output.type;
  return (
    <div className="space-y-3" data-testid="rule-call">
      <RulePicker id={id} picked={picked} rule={call.key} pin={call.pin} disabled={disabled} codeRules={false} onChange={(v) => onChange({ key: v.rule, pin: v.pin, inputs: v.rule === call.key ? call.inputs : {} })} />
      {call.key ? (
        <p className="text-xs text-muted-foreground" data-testid="rule-call-summary">
          Calls {call.key}, {pinText(call.pin, picked.rule?.inForce?.versionNo ?? null)}.
        </p>
      ) : null}
      {expect && output !== undefined && output !== expect ? (
        <p className="text-xs text-warning-foreground" data-testid="rule-call-output">
          This rule gives {typeText(output)}, not true or false: the condition passes when the value is not empty, zero or false.
        </p>
      ) : null}
      {call.key ? (
        <div className="space-y-2">
          <h4 className={sectionTitleClass}>Inputs</h4>
          {Object.keys(decls).length === 0 ? <p className="text-xs text-muted-foreground">{picked.version ? "This rule has no inputs." : "The inputs show once the rule has a published version."}</p> : null}
          {Object.entries(decls).map(([name, decl]) => (
            <CallInputLine
              key={name}
              id={`${id}-in-${name}`}
              name={name}
              decl={decl}
              value={Object.hasOwn(call.inputs, name) ? call.inputs[name] : undefined}
              paths={paths}
              known={picked.version !== null}
              disabled={disabled}
              onChange={(v) => {
                const inputs = { ...call.inputs };
                if (v === undefined) delete inputs[name];
                else inputs[name] = v;
                onChange({ ...call, inputs });
              }}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

const constText = (v: unknown): string => (typeof v === "string" ? v : JSON.stringify(v) ?? "");

function CallInputLine({ id, name, decl, value, paths, known, onChange, disabled }: {
  id: string;
  name: string;
  /** null: not declared by the version (or the version is not loaded: `known` is false). */
  decl: RuleInputDecl | null;
  value: unknown;
  paths: ConditionPath[];
  known: boolean;
  onChange: (v: unknown) => void;
  disabled?: boolean;
}) {
  const k = callInputKind(value);
  const [text, setText] = React.useState(() => (k.kind === "const" ? constText(k.value) : ""));
  const selected = k.kind === "path" ? `p:${k.path}` : k.kind;
  const missing = decl !== null && decl.required && (decl.default === undefined || decl.default === null) && k.kind === "unset";
  return (
    <div className="grid grid-cols-[minmax(0,9rem)_minmax(0,1fr)] items-start gap-2" data-testid="rule-call-input" data-input={name}>
      <label htmlFor={id} className="pt-1.5 text-sm">
        <span className="font-mono">{name}</span>{" "}
        <span className="text-xs text-muted-foreground">{decl ? `${typeText(decl.type)}${decl.required ? "" : ", optional"}` : "not declared"}</span>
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
            if (v === "unset") onChange(undefined);
            else if (v === "const") onChange(constInput(text));
            else if (v.startsWith("p:")) onChange({ var: v.slice(2) });
          }}
        >
          <option value="unset">Not set</option>
          {paths.map((p) => (
            <option key={p.path} value={`p:${p.path}`}>
              {p.label ? `${p.label} (${p.path})` : p.path}
            </option>
          ))}
          {k.kind === "path" && !paths.some((p) => p.path === k.path) ? <option value={selected}>{k.path}</option> : null}
          <option value="const">A fixed value...</option>
          {k.kind === "expr" ? <option value="expr">An expression (kept as it is)</option> : null}
        </select>
        {k.kind === "const" ? (
          <Input
            aria-label={`Value of ${name}`}
            className="h-8 font-mono text-sm"
            value={text}
            disabled={disabled}
            placeholder="15, true or text"
            onChange={(e) => {
              setText(e.target.value);
              onChange(constInput(e.target.value));
            }}
          />
        ) : null}
        {missing ? <p className="text-xs text-destructive">Required: pick where its value comes from.</p> : null}
        {decl === null && known ? <p className="text-xs text-muted-foreground">The rule&apos;s version does not declare this input: choose Not set to remove it.</p> : null}
      </div>
    </div>
  );
}
