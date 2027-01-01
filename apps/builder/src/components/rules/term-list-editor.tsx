"use client";

// The term list as lines: sign, source and multiplier (expression text), condition, label and bracket membership per line,
// a bracket list (shared condition and its lines) and the round places. Expression text stays local while it does not
// parse; the body only receives what parses. Problems at `/lines/N...` show under their line.
import * as React from "react";
import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import type { Problem, RuleParamDecl, TermListBody } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { parseFormula, textOfBody } from "./expression-text";
import {
  addBracket, addLine, clearLineField, emptyTermList, isTermListShape, moveLine, removeBracket, removeLine, setBracketWhen, setLine, setRound, toggleLineInBracket,
} from "./term-list-model";
import { sectionTitleClass } from "@wb/ui/lib/typography";

type Params = Record<string, RuleParamDecl>;

/** A well-formed term list from whatever the body holds, or null when it is not one. */
function asTermList(body: unknown): TermListBody | null {
  return isTermListShape(body) ? body : null;
}

const underLine = (ps: Problem[], i: number) => ps.filter((p) => p.path === `/lines/${i}` || p.path?.startsWith(`/lines/${i}/`));
const underBracket = (ps: Problem[], i: number) => ps.filter((p) => p.path === `/brackets/${i}` || p.path?.startsWith(`/brackets/${i}/`));

/** Expression text that parses on every change; `optional` lets empty text mean "no expression" (null). */
function ExprField({
  value, params, optional, onCommit, disabled, label, testId,
}: {
  value: unknown;
  params: Params;
  optional: boolean;
  onCommit: (expr: unknown) => void;
  disabled: boolean;
  label: string;
  testId?: string;
}) {
  const canonical = value === undefined ? "" : textOfBody(value, params);
  const [text, setText] = React.useState(canonical);
  const [error, setError] = React.useState<string | null>(null);
  const last = React.useRef(canonical);
  React.useEffect(() => {
    if (canonical === last.current) return;
    last.current = canonical;
    setText(canonical);
    setError(null);
  }, [canonical]);
  return (
    <div>
      <Input
        value={text}
        disabled={disabled}
        aria-label={label}
        aria-invalid={error !== null}
        data-testid={testId}
        className={`h-8 min-w-32 font-mono text-xs ${error ? "border-destructive" : ""}`}
        onChange={(e) => {
          setText(e.target.value);
          const r = parseFormula(e.target.value, params);
          if (!r.ok) return setError(r.marker.message);
          if (r.expr === null && !optional) return setError("A source is required.");
          setError(null);
          last.current = r.expr === null ? "" : textOfBody(r.expr, params);
          onCommit(r.expr);
        }}
      />
      {error && <p role="alert" className="mt-0.5 max-w-48 text-xs text-destructive">{error}</p>}
    </div>
  );
}

function Problems({ list, testId }: { list: Problem[]; testId: string }) {
  if (list.length === 0) return null;
  return (
    <ul data-testid={testId} className="mt-1 space-y-0.5">
      {list.map((p, i) => (
        <li key={i} className={`text-xs ${p.level === "error" ? "text-destructive" : "text-muted-foreground"}`}>{p.message}</li>
      ))}
    </ul>
  );
}

export function TermListEditor({
  body, params, problems, editable, onChange,
}: {
  body: unknown;
  params: Params;
  problems: Problem[];
  editable: boolean;
  onChange: (body: TermListBody) => void;
}) {
  // Bumps when lines or brackets move or go away, so index-keyed fields drop their stale local text.
  const [rev, setRev] = React.useState(0);
  const restructure = (b: TermListBody) => {
    setRev((r) => r + 1);
    onChange(b);
  };
  const list = asTermList(body);
  if (list === null) {
    return (
      <div className="space-y-2 rounded-md border border-dashed p-4 text-sm text-muted-foreground">
        <p>This body is not a term list.</p>
        {editable && <Button size="sm" variant="outline" onClick={() => onChange(emptyTermList())}>Start a term list</Button>}
      </div>
    );
  }
  const brackets = list.brackets ?? [];
  const off = !editable;
  const last = list.lines.length - 1;
  return (
    <div className="space-y-4">
      <div className="space-y-2" data-testid="rule-term-lines">
        {list.lines.length === 0 && <p className="text-sm text-muted-foreground">No lines yet.</p>}
        {list.lines.map((line, i) => (
          <div key={i} data-testid={`rule-term-line-${i}`} className="rounded-md border p-2">
            <div className="flex flex-wrap items-start gap-2">
              <span className="w-5 pt-2 text-xs text-muted-foreground">{i}</span>
              <Select value={String(line.sign)} disabled={off} onValueChange={(v) => onChange(setLine(list, i, { sign: v === "-1" ? -1 : 1 }))}>
                <SelectTrigger className="h-8 w-16" aria-label={`Line ${i} sign`} data-testid={`rule-term-sign-${i}`}><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="1">+</SelectItem>
                  <SelectItem value="-1">-</SelectItem>
                </SelectContent>
              </Select>
              <ExprField key={`${rev}`} value={line.source} params={params} optional={false} disabled={off} label={`Line ${i} source`} testId={`rule-term-source-${i}`} onCommit={(source) => onChange(setLine(list, i, { source: source as TermListBody["lines"][number]["source"] }))} />
              <span className="pt-1.5 text-xs text-muted-foreground">×</span>
              <ExprField key={`${rev}`} value={line.multiplier} params={params} optional disabled={off} label={`Line ${i} multiplier`} testId={`rule-term-multiplier-${i}`} onCommit={(m) => onChange(m === null ? clearLineField(list, i, "multiplier") : setLine(list, i, { multiplier: m as never }))} />
              <ExprField key={`${rev}`} value={line.when} params={params} optional disabled={off} label={`Line ${i} condition`} testId={`rule-term-when-${i}`} onCommit={(w) => onChange(w === null ? clearLineField(list, i, "when") : setLine(list, i, { when: w as never }))} />
              <Input
                value={line.label ?? ""}
                disabled={off}
                placeholder="Label"
                aria-label={`Line ${i} label`}
                data-testid={`rule-term-label-${i}`}
                className="h-8 w-32 text-xs"
                onChange={(e) => onChange(e.target.value === "" ? clearLineField(list, i, "label") : setLine(list, i, { label: e.target.value }))}
              />
              <div className="flex items-center gap-1" role="group" aria-label={`Line ${i} brackets`}>
                {brackets.map((b, bi) => (
                  <Button
                    key={bi}
                    type="button"
                    size="sm"
                    variant={b.lines.includes(i) ? "default" : "outline"}
                    className="h-7 px-2 text-xs"
                    disabled={off}
                    aria-pressed={b.lines.includes(i)}
                    aria-label={`Line ${i} in bracket ${bi}`}
                    data-testid={`rule-term-bracket-${i}-${bi}`}
                    onClick={() => onChange(toggleLineInBracket(list, bi, i))}
                  >
                    B{bi}
                  </Button>
                ))}
              </div>
              {editable && (
                <div className="ml-auto flex items-center gap-1">
                  <Button type="button" size="icon" variant="ghost" className="size-7" aria-label={`Move line ${i} up`} data-testid={`rule-term-up-${i}`} disabled={i === 0} onClick={() => restructure(moveLine(list, i, i - 1))}><ArrowUp className="size-3.5" /></Button>
                  <Button type="button" size="icon" variant="ghost" className="size-7" aria-label={`Move line ${i} down`} data-testid={`rule-term-down-${i}`} disabled={i === last} onClick={() => restructure(moveLine(list, i, i + 1))}><ArrowDown className="size-3.5" /></Button>
                  <Button type="button" size="icon" variant="ghost" className="size-7" aria-label={`Remove line ${i}`} data-testid={`rule-term-remove-${i}`} onClick={() => restructure(removeLine(list, i))}><Trash2 className="size-3.5" /></Button>
                </div>
              )}
            </div>
            <Problems list={underLine(problems, i)} testId={`rule-term-problems-${i}`} />
          </div>
        ))}
        {editable && (
          <Button type="button" size="sm" variant="outline" data-testid="rule-term-add" onClick={() => onChange(addLine(list))}>
            <Plus className="size-3.5" /> Add line
          </Button>
        )}
      </div>

      <div className="space-y-2" data-testid="rule-term-brackets">
        <h3 className={sectionTitleClass}>Brackets (one condition shared by several lines)</h3>
        {brackets.map((b, bi) => (
          <div key={bi} className="rounded-md border p-2">
            <div className="flex flex-wrap items-start gap-2">
              <span className="pt-1.5 text-xs">B{bi}</span>
              <ExprField key={`${rev}`} value={b.when} params={params} optional={false} disabled={off} label={`Bracket ${bi} condition`} testId={`rule-term-bracket-when-${bi}`} onCommit={(w) => onChange(setBracketWhen(list, bi, w))} />
              <span className="pt-1.5 text-xs text-muted-foreground" data-testid={`rule-term-bracket-lines-${bi}`}>
                {b.lines.length === 0 ? "no lines" : `lines ${b.lines.join(", ")}`}
              </span>
              {editable && (
                <Button type="button" size="icon" variant="ghost" className="ml-auto size-7" aria-label={`Remove bracket ${bi}`} data-testid={`rule-term-bracket-remove-${bi}`} onClick={() => restructure(removeBracket(list, bi))}><Trash2 className="size-3.5" /></Button>
              )}
            </div>
            <Problems list={underBracket(problems, bi)} testId={`rule-term-bracket-problems-${bi}`} />
          </div>
        ))}
        {editable && (
          <Button type="button" size="sm" variant="outline" data-testid="rule-term-bracket-add" onClick={() => onChange(addBracket(list))}>
            <Plus className="size-3.5" /> Add bracket
          </Button>
        )}
      </div>

      <label className="flex items-center gap-2 text-sm">
        Round places
        <Input
          type="number"
          min={0}
          step={1}
          value={list.round ?? ""}
          disabled={off}
          placeholder="none"
          data-testid="rule-term-round"
          className="h-8 w-24"
          onChange={(e) => {
            const v = e.target.value;
            if (v === "") return onChange(setRound(list, null));
            const n = Number(v);
            if (Number.isInteger(n) && n >= 0) onChange(setRound(list, n));
          }}
        />
      </label>
    </div>
  );
}
