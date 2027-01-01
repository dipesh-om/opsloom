"use client";

import * as React from "react";
import { ArrowRightIcon, PlusIcon, SparklesIcon, Trash2Icon, XIcon } from "lucide-react";
import type { ColumnDTO, MyAccessDTO, RuleInputDecl, RuleInputMapping, RuleInputSource, SyncTransform, TypeSchema } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { autoMap, columnOptions, matchByExtra, matchChoices, sourceSuggestions } from "@/components/inflow/mapping";
import { newRowUid, type MappingRow } from "@/components/inflow/sync-form";
import { FormulaField } from "@/components/rules/formula-field";
import { typeText } from "@/components/rules/input-mapping.ts";
import { constInput } from "@/components/rules/rule-call";
import { RulePicker, usePickedRule } from "@/components/rules/rule-picker";
import { useQuery } from "@tanstack/react-query";
import { usePlatform } from "@/lib/platform";
import { useTableColumns } from "@/components/rules/table-pick";
import { FunctionPicker } from "@/components/workflow/function-picker";
import { nativeSelectClass } from "@wb/ui/lib/native-select";

type TransformKind = "function" | "rule" | "expression";
const kindOf = (t: SyncTransform | undefined): TransformKind => (t === undefined || "functionId" in t ? "function" : "rule" in t ? "rule" : "expression");
const SELECT = `${nativeSelectClass} disabled:opacity-60`;

/**
 * "Match by" under a link column: the linked row is found by its id (the default) or by a unique column of the linked table.
 * The choices are UX only: the server refuses a column that is not unique, not ready or not visible when the sync is saved.
 */
function MatchByField({ n, linkTableId, value, disabled, onChange }: { n: number; linkTableId: string; value: { columnId: string } | undefined; disabled: boolean; onChange: (m: { columnId: string } | undefined) => void }) {
  const { columns, loaded: columnsLoaded, query } = useTableColumns(linkTableId);
  const helpId = React.useId();
  // The reader's own column levels hide what they cannot see; the server still refuses such a column when the sync is saved (a column with no level, or levels not loaded yet, is not offered: the same fail-closed rule).
  const platform = usePlatform();
  const access = useQuery({ queryKey: ["table", linkTableId, "my-access"], queryFn: () => platform.get<MyAccessDTO>(`/v1/tables/${linkTableId}/my-access`), enabled: !!linkTableId, retry: false });
  const loaded = columnsLoaded && access.isSuccess;
  const choices = matchChoices(columns, access.data?.columns ?? {});
  const extra = matchByExtra({ loaded, failed: query.isError || access.isError, value, choices });
  return (
    <div className="flex items-center gap-2 pl-1">
      <span className="shrink-0 text-xs text-muted-foreground">Match by</span>
      <select
        aria-label={`Match by, row ${n + 1}`}
        aria-describedby={`${helpId}`}
        data-testid="mapping-match-by"
        className={SELECT}
        value={value?.columnId ?? ""}
        disabled={disabled || !loaded}
        onChange={(e) => onChange(e.target.value === "" ? undefined : { columnId: e.target.value })}
      >
        {choices.map((c) => (
          <option key={c.columnId ?? ""} value={c.columnId ?? ""} disabled={c.disabled !== null}>
            {c.label}
            {c.disabled && ` (${c.disabled})`}
          </option>
        ))}
        {extra && value && <option value={value.columnId}>{extra.label}</option>}
      </select>
      {extra?.retry && !value && <span role="alert" className="text-xs text-destructive">{extra.label}</span>}
      {extra?.retry && (
        <Button type="button" size="sm" variant="ghost" onClick={() => void Promise.all([query.refetch(), access.refetch()])}>
          Retry
        </Button>
      )}
      <span id={helpId} className="text-xs text-muted-foreground">The source value is looked up in this column of the linked table; leave it on Row ID if the source holds row ids.</span>
    </div>
  );
}

const linkTableOf = (columns: ColumnDTO[], columnId: string): string | null => {
  const c = columns.find((x) => x.id === columnId);
  return c && c.type === "link" && c.linkTableId ? c.linkTableId : null;
};

function withoutMatchBy(row: MappingRow): MappingRow {
  const copy = { ...row };
  delete copy.matchBy;
  return copy;
}

function withoutTransform(row: MappingRow): MappingRow {
  const copy = { ...row };
  delete copy.transform;
  return copy;
}

/**
 * Mapping rows `source → column (+ transform)`. Each row shows its problems inline: the design-time type check against the
 * confirmed record schema (UX only, the server re-checks), what is incomplete (after a save attempt), and what the server
 * said about that row. Rows are keyed by uid, never by content; `update` takes an updater so two quick edits never clobber.
 */
export function MappingEditor({
  ws,
  rows,
  update,
  columns,
  recordSchema,
  suggestSchema,
  disabled,
  messages,
  onFormulaValidity,
  warnings,
  inferred,
  serverMessages,
  autoMapHint,
}: {
  ws: string;
  rows: MappingRow[];
  update: (fn: (rows: MappingRow[]) => MappingRow[]) => void;
  columns: ColumnDTO[];
  /** The confirmed record schema (drives type checks and Auto-map), or null. */
  recordSchema: TypeSchema | null;
  /** Any known field list for path suggestions (may be an unconfirmed inference). */
  suggestSchema: TypeSchema | null;
  disabled: boolean;
  /** Row uid → what blocks saving it (incomplete rows only after a save attempt; the parent decides). */
  messages: Record<number, string>;
  /** Row uid → false while that row's expression text does not parse (the parent must not save). */
  onFormulaValidity?: (uid: number, valid: boolean) => void;
  /** Row uid → a type problem against an inferred schema: a warning, the server would accept it. */
  warnings: Record<number, string>;
  /** The record schema was inferred from a sample (the builder's guess, not the connector's). */
  inferred: boolean;
  /** Row index → what the server said about it in the last refused save. */
  serverMessages: Record<number, string[]>;
  autoMapHint: string | null;
}) {
  const listId = React.useId();
  const [openTransforms, setOpenTransforms] = React.useState<Set<number>>(new Set());
  const usedIds = rows.map((r) => r.columnId).filter((id) => id !== "");
  const patch = (uid: number, p: Partial<MappingRow>) => update((rs) => rs.map((r) => (r.uid === uid ? { ...r, ...p } : r)));
  const canAuto = recordSchema !== null && !disabled;

  return (
    <div className="space-y-2" data-testid="mapping-editor">
      <datalist id={listId}>
        {sourceSuggestions(suggestSchema).map((s) => (
          <option key={s} value={s} />
        ))}
      </datalist>
      {rows.length === 0 && <p className="text-xs text-muted-foreground">No mapping rows yet. Each row copies a field of the source record into a column.</p>}
      <ul className="space-y-2">
        {rows.map((r, n) => {
          const unique = [...new Set([...(messages[r.uid] ? [messages[r.uid]!] : []), ...(serverMessages[n] ?? [])])];
          const warning = warnings[r.uid];
          const showTransform = r.transform !== undefined || openTransforms.has(r.uid);
          return (
            <li key={r.uid} data-testid="mapping-row" className="space-y-1.5 rounded-md border bg-background p-2">
              <div className="flex flex-wrap items-center gap-2">
                <Input
                  className="min-w-40 flex-1 font-mono"
                  aria-label={`Source path, row ${n + 1}`}
                  aria-invalid={unique.length > 0 || undefined}
                  list={listId}
                  placeholder="$.field"
                  value={r.source}
                  disabled={disabled}
                  onChange={(e) => patch(r.uid, { source: e.target.value })}
                />
                <ArrowRightIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                <div className="min-w-40 flex-1">
                  <Select value={r.columnId} disabled={disabled} onValueChange={(id) => update((rs) => rs.map((x) => (x.uid === r.uid ? { ...withoutMatchBy(x), columnId: id } : x)))}>
                    <SelectTrigger className="w-full" aria-label={`Column, row ${n + 1}`}>
                      <SelectValue placeholder="Pick a column" />
                    </SelectTrigger>
                    <SelectContent>
                      {columnOptions(columns, usedIds, r.columnId).map((o) => (
                        <SelectItem key={o.value} value={o.value} disabled={o.disabled}>
                          {o.label}
                          {o.disabled && " (already mapped)"}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                {!showTransform && !disabled && (
                  <Button type="button" size="sm" variant="ghost" onClick={() => setOpenTransforms((s) => new Set(s).add(r.uid))}>
                    Add transform
                  </Button>
                )}
                {!disabled && (
                  <Button type="button" size="icon" variant="ghost" aria-label={`Remove mapping row ${n + 1}`} onClick={() => update((rs) => rs.filter((x) => x.uid !== r.uid))}>
                    <Trash2Icon />
                  </Button>
                )}
              </div>
              {linkTableOf(columns, r.columnId) !== null && (
                <MatchByField
                  n={n}
                  linkTableId={linkTableOf(columns, r.columnId)!}
                  value={r.matchBy}
                  disabled={disabled}
                  onChange={(m) => update((rs) => rs.map((x) => (x.uid === r.uid ? (m ? { ...x, matchBy: m } : withoutMatchBy(x)) : x)))}
                />
              )}
              {showTransform && (
                <div className="flex items-center gap-2 pl-1">
                  <span className="shrink-0 text-xs text-muted-foreground">Transform</span>
                  <select
                    aria-label={`Transform kind, row ${n + 1}`}
                    data-testid="mapping-transform-kind"
                    className={SELECT}
                    value={kindOf(r.transform)}
                    disabled={disabled}
                    onChange={(e) => {
                      const k = e.target.value as TransformKind;
                      if (k === kindOf(r.transform)) return;
                      if (k === "rule") patch(r.uid, { transform: { rule: "", pin: null, inputs: {} } });
                      else if (k === "expression") patch(r.uid, { transform: { expression: { var: "value" } } });
                      else update((rs) => rs.map((x) => (x.uid === r.uid ? withoutTransform(x) : x)));
                    }}
                  >
                    <option value="function">Function</option>
                    <option value="rule">Rule</option>
                    <option value="expression">Expression</option>
                  </select>
                  <div className="min-w-40 flex-1">
                    {kindOf(r.transform) === "function" ? (
                      <FunctionPicker ws={ws} label={`Transform function, row ${n + 1}`} value={r.transform && "functionId" in r.transform ? r.transform : null} disabled={disabled} onChange={(ref) => patch(r.uid, { transform: ref })} />
                    ) : null}
                  </div>
                  {!disabled && (
                    <Button
                      type="button"
                      size="icon"
                      variant="ghost"
                      aria-label={`Remove transform, row ${n + 1}`}
                      onClick={() => {
                        setOpenTransforms((s) => {
                          const next = new Set(s);
                          next.delete(r.uid);
                          return next;
                        });
                        update((rs) => rs.map((x) => (x.uid === r.uid ? withoutTransform(x) : x)));
                      }}
                    >
                      <XIcon />
                    </Button>
                  )}
                </div>
              )}
              {showTransform && r.transform && "rule" in r.transform ? (
                <SyncRuleTransform id={`${listId}-${r.uid}`} value={r.transform} disabled={disabled} onChange={(t) => patch(r.uid, { transform: t })} />
              ) : null}
              {showTransform && r.transform && "expression" in r.transform ? (
                <div className="pl-1">
                  <FormulaField
                    id={`${listId}-${r.uid}-expr`}
                    label={`Transform expression, row ${n + 1}`}
                    value={r.transform.expression}
                    disabled={disabled}
                    placeholder="value / 100"
                    onValidity={(ok) => onFormulaValidity?.(r.uid, ok)}
                    help="Reads value (the source field) and record (the whole record, e.g. record.status); its result is the column's value."
                    onChange={(expr) => patch(r.uid, { transform: { expression: (expr ?? null) as never } })}
                  />
                </div>
              ) : null}
              {showTransform && kindOf(r.transform) === "function" && <p className="pl-1 text-xs text-muted-foreground">The function receives {"{value, record}"} and returns the column&apos;s value; its declared output type is what is checked.</p>}
              {warning && unique.length === 0 && (
                <p data-testid="mapping-warning" className="text-xs text-warning-foreground">
                  {warning}. {inferred ? "The type comes from a sample, so this is only a warning; correct the inferred type above if it is wrong." : ""}
                </p>
              )}
              {unique.length > 0 && (
                <ul role="alert" data-testid="mapping-issue" className="space-y-0.5 text-xs text-destructive">
                  {unique.map((m) => (
                    <li key={m}>{m}</li>
                  ))}
                </ul>
              )}
            </li>
          );
        })}
      </ul>
      {!disabled && (
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" variant="outline" onClick={() => update((rs) => [...rs, { uid: newRowUid(), source: "", columnId: "" }])}>
            <PlusIcon /> Add row
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!canAuto}
            title={canAuto ? undefined : (autoMapHint ?? "Auto-map needs a known record schema")}
            onClick={() => recordSchema && update((rs) => [...rs, ...autoMap(recordSchema, columns, rs.map((x) => ({ source: x.source, columnId: x.columnId }))).map((m) => ({ uid: newRowUid(), ...m }))])}
          >
            <SparklesIcon /> Auto-map
          </Button>
          {!canAuto && autoMapHint && <span className="text-xs text-muted-foreground">{autoMapHint}</span>}
        </div>
      )}
    </div>
  );
}

type RuleTransformValue = { rule: string; pin?: number | null; inputs?: RuleInputMapping };

/**
 * A rule transform of a sync mapping: the rule (no code rules) and where each declared input comes from: the source
 * field's value (`{input: "value"}`), another field of the record (`{input: "$.path"}`) or a fixed value. An input named
 * `value` with no source reads the value. The server checks the rule and the types on save.
 */
function SyncRuleTransform({ id, value, onChange, disabled }: { id: string; value: RuleTransformValue; onChange: (t: RuleTransformValue) => void; disabled: boolean }) {
  const pin = value.pin ?? null;
  const inputs = value.inputs ?? {};
  const picked = usePickedRule(value.rule, pin);
  const decls: Record<string, RuleInputDecl | null> = picked.inputs ? { ...picked.inputs } : {};
  for (const k of Object.keys(inputs)) if (!(k in decls)) decls[k] = null;
  const set = (name: string, src: RuleInputSource | null) => {
    const next = { ...inputs };
    if (src) next[name] = src;
    else delete next[name];
    onChange({ ...value, inputs: next });
  };
  return (
    <div className="space-y-2 rounded-md border border-dashed p-2" data-testid="mapping-rule-transform">
      <RulePicker id={id} picked={picked} rule={value.rule} pin={pin} disabled={disabled} codeRules={false} error={value.rule === "" ? "Pick a rule" : undefined} onChange={(v) => onChange({ rule: v.rule, pin: v.pin, inputs: v.rule === value.rule ? inputs : {} })} />
      {value.rule && Object.keys(decls).length === 0 ? <p className="text-xs text-muted-foreground">{picked.version ? "This rule has no inputs." : "The inputs show once the rule has a published version."}</p> : null}
      {Object.entries(decls).map(([name, decl]) => (
        <SyncInputLine key={name} id={`${id}-in-${name}`} name={name} decl={decl} source={Object.hasOwn(inputs, name) ? inputs[name]! : null} disabled={disabled} onChange={(src) => set(name, src)} />
      ))}
      <p className="text-xs text-muted-foreground">The rule&apos;s output is the column&apos;s value; the version is picked by the sync&apos;s rules date.</p>
    </div>
  );
}

function SyncInputLine({ id, name, decl, source, onChange, disabled }: { id: string; name: string; decl: RuleInputDecl | null; source: RuleInputSource | null; onChange: (s: RuleInputSource | null) => void; disabled: boolean }) {
  const kind = !source ? "" : "input" in source ? (source.input === "value" ? "value" : "field") : "const" in source ? "const" : "other";
  const [text, setText] = React.useState(() => (source && "input" in source && source.input !== "value" ? source.input : source && "const" in source ? (typeof source.const === "string" ? source.const : JSON.stringify(source.const)) : ""));
  return (
    <div className="grid grid-cols-[minmax(0,9rem)_minmax(0,1fr)] items-start gap-2" data-testid="mapping-rule-input" data-input={name}>
      <label htmlFor={id} className="pt-1.5 text-sm">
        <span className="font-mono">{name}</span> <span className="text-xs text-muted-foreground">{decl ? `${typeText(decl.type)}${decl.required ? "" : ", optional"}` : "not declared"}</span>
      </label>
      <div className="flex flex-wrap gap-1.5">
        <select
          id={id}
          className={SELECT}
          value={kind}
          disabled={disabled}
          onChange={(e) => {
            const k = e.target.value;
            if (k === "") onChange(null);
            else if (k === "value") onChange({ input: "value" });
            else if (k === "field") onChange({ input: text.startsWith("$") ? text : "$." });
            else if (k === "const") onChange({ const: constInput(text) });
          }}
        >
          <option value="">{name === "value" ? "The source value (same name)" : "Not set"}</option>
          <option value="value">The source value</option>
          <option value="field">A field of the record...</option>
          <option value="const">A fixed value...</option>
          {kind === "other" ? <option value="other">Another source (kept as it is)</option> : null}
        </select>
        {kind === "field" || kind === "const" ? (
          <Input
            aria-label={kind === "field" ? `Record path of ${name}` : `Value of ${name}`}
            className="h-8 min-w-32 flex-1 font-mono text-sm"
            value={text}
            disabled={disabled}
            placeholder={kind === "field" ? "$.distance_km" : "15, true or text"}
            onChange={(e) => {
              setText(e.target.value);
              onChange(kind === "field" ? { input: e.target.value } : { const: constInput(e.target.value) });
            }}
          />
        ) : null}
      </div>
    </div>
  );
}
