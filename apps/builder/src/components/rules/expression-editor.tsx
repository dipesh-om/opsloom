"use client";

// The formula editor of the Body tab: text with an inline error marker (line and column from `parseExpr`) and type
// problems under the field. Boolean-output rules can switch to condition rows. The text is local while it does not
// parse; the draft only receives a body that parses (an empty text is no body).
import * as React from "react";
import type { Problem, RuleInputDecl, RuleOutputDecl, RuleParamDecl } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { Textarea } from "@wb/ui/components/textarea";
import { ConditionRows } from "./condition-rows";
import { formulaProblems, paramsKey, parseFormula, textOfBody, type Marker } from "./expression-text";

export function ExpressionEditor({
  body, inputs, params, output, editable, onChange,
}: {
  body: unknown;
  inputs: Record<string, RuleInputDecl>;
  params: Record<string, RuleParamDecl>;
  output: RuleOutputDecl;
  editable: boolean;
  onChange: (body: unknown) => void;
}) {
  const boolean = output.type === "boolean";
  const [rows, setRows] = React.useState(false);
  const [text, setText] = React.useState(() => textOfBody(body, params));
  const [marker, setMarker] = React.useState<Marker | null>(null);

  // Re-sync when the body changes from elsewhere (the JSON tab, the rows), never while it is what this text parses to.
  const lastBody = React.useRef(JSON.stringify(body ?? null));
  const lastParams = React.useRef(paramsKey(params));
  const pKey = paramsKey(params);
  React.useEffect(() => {
    const json = JSON.stringify(body ?? null);
    if (json === lastBody.current && pKey === lastParams.current) return;
    // Only the params changed while the text does not parse: keep what is being typed (its marker stays too).
    if (json === lastBody.current && marker !== null) {
      lastParams.current = pKey;
      return;
    }
    lastBody.current = json;
    lastParams.current = pKey;
    setText(textOfBody(body, params));
    setMarker(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `marker` is read, not a trigger
  }, [body, params, pKey]);

  // Rows own the body while shown; the text is re-derived when switching back (and the marker cleared).
  const push = (expr: unknown) => {
    lastBody.current = JSON.stringify(expr ?? null);
    onChange(expr);
  };
  const pushRows = (expr: unknown) => {
    push(expr);
    setText(textOfBody(expr, params));
    setMarker(null);
  };
  const edit = (next: string) => {
    setText(next);
    const r = parseFormula(next, params);
    if (!r.ok) return setMarker(r.marker);
    setMarker(null);
    push(r.expr);
  };

  const typeProblems = React.useMemo<Problem[]>(() => formulaProblems(body, inputs, params), [body, inputs, params]);
  const showRows = boolean && rows;

  return (
    <div className="space-y-2" data-testid="rule-expression-editor">
      {boolean && (
        <div className="flex gap-1" role="group" aria-label="Formula view">
          <Button type="button" size="xs" variant={showRows ? "ghost" : "secondary"} aria-pressed={!showRows} onClick={() => { if (showRows) { setText(textOfBody(body, params)); setMarker(null); } setRows(false); }} data-testid="rule-view-text">
            Formula
          </Button>
          <Button type="button" size="xs" variant={showRows ? "secondary" : "ghost"} aria-pressed={showRows} disabled={marker !== null} onClick={() => setRows(true)} data-testid="rule-view-rows">
            Conditions
          </Button>
        </div>
      )}
      {showRows ? (
        <ConditionRows body={body} inputs={inputs} params={params} editable={editable} onChange={pushRows} />
      ) : (
        <>
          <Textarea
            data-testid="rule-body-text"
            aria-label="Formula"
            aria-invalid={marker !== null}
            value={text}
            readOnly={!editable}
            rows={4}
            spellCheck={false}
            className="font-mono text-sm"
            placeholder="(visit_km + base_km_per_day) × rate_per_km"
            onChange={(e) => edit(e.target.value)}
          />
          {marker && (
            <p data-testid="rule-body-unsaved" className="text-xs text-muted-foreground">
              Unsaved formula: fix the error to apply it.
            </p>
          )}
          {marker && (
            <p role="alert" data-testid="rule-body-error" data-line={marker.line} data-column={marker.column} className="text-xs text-destructive">
              Line {marker.line}, column {marker.column}: {marker.message}
            </p>
          )}
        </>
      )}
      {typeProblems.length > 0 && (
        <ul data-testid="rule-body-type-problems" className="space-y-0.5 text-xs text-destructive">
          {typeProblems.map((p, i) => (
            <li key={i}>{p.message}</li>
          ))}
        </ul>
      )}
    </div>
  );
}
