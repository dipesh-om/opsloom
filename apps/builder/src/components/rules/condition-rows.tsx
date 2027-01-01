"use client";

// Boolean formulas as ALL/ANY rows (`ConditionEditor`), with the sentence (`printExpr`) always visible below.
// The rows read paths, so a `{param}` reference shows as a path and is written back as `{param}`.
import * as React from "react";
import type { RuleInputDecl, RuleParamDecl } from "@wb/types";
import { ConditionEditor } from "@wb/ui/blocks/condition-editor";
import { conditionFields, normalizeRowsBody, swapParamRefs, textOfBody } from "./expression-text";

export function ConditionRows({
  body, inputs, params, editable, onChange,
}: {
  body: unknown;
  inputs: Record<string, RuleInputDecl>;
  params: Record<string, RuleParamDecl>;
  editable: boolean;
  onChange: (expr: unknown) => void;
}) {
  const fields = React.useMemo(() => conditionFields(inputs, params), [inputs, params]);
  const value = React.useMemo(() => swapParamRefs(body, params, "var"), [body, params]);
  return (
    <div className="space-y-2" data-testid="rule-condition-rows">
      <ConditionEditor
        value={value}
        fields={fields}
        disabled={!editable}
        emptyText="No condition yet."
        onChange={(v) => onChange(v === undefined ? null : normalizeRowsBody(swapParamRefs(v, params, "param")))}
      />
      <p data-testid="rule-condition-sentence" className="rounded-md bg-muted/40 px-2 py-1 font-mono text-xs">
        {textOfBody(body, params) || "(empty)"}
      </p>
    </div>
  );
}
