"use client";

// The field inspector: label, help, width, flags and the rules that fit the field's type. A field bound to a column
// takes key and type from it and may only tighten the column: a required column stays required, and a range or
// length looser than the column's is refused (shown next to the input, never applied). Its logic (visible, required and
// read-only when, and a computed field's formula) reads the form's fields as `form.<key>` and may call a rule.
import * as React from "react";
import { PlusIcon, XIcon } from "lucide-react";
import { Field } from "@wb/ui/blocks/field";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { Switch } from "@wb/ui/components/switch";
import type { ColumnDTO, FormField, FormSection } from "@wb/types";
import type { ConditionPath } from "@wb/ui/blocks/condition-editor";
import { FormulaField } from "@/components/rules/formula-field";
import { RuleConditionEditor } from "@/components/rules/rule-condition";
import { canLoosen, looseningRules, ruleNumber } from "./bind";
import type { panelOptions } from "./panel-options";
import { NUMERIC_TYPES, TEXT_TYPES, typeLabel } from "./field-types";
import { sectionTitleClass } from "@wb/ui/lib/typography";
import { cn } from "@wb/ui/lib/utils";

const KEY_RE = /^[a-z][a-z0-9_]{0,62}$/;

/** `fields.rules` with `name` set (or removed when `value` is undefined); `rules` disappears when it empties. */
export function withRule(field: FormField, name: string, value: unknown): FormField {
  const rules = { ...(field.rules ?? {}) };
  if (value === undefined) delete rules[name];
  else rules[name] = value;
  const { rules: _drop, ...rest } = field;
  void _drop;
  return Object.keys(rules).length > 0 ? { ...rest, rules } : rest;
}

type LogicKey = "visible_if" | "required_if" | "read_only_if";

/** The field with a logic condition set, or removed when it is null. */
function withLogic(field: FormField, name: LogicKey, value: unknown): FormField {
  const { [name]: _drop, ...rest } = field;
  void _drop;
  return value === null || value === undefined ? rest : { ...rest, [name]: value as FormField[LogicKey] };
}

const LOGIC: { name: LogicKey; label: string; empty: string }[] = [
  { name: "visible_if", label: "Show when", empty: "Always shown." },
  { name: "required_if", label: "Required when", empty: "Only the Required switch applies." },
  { name: "read_only_if", label: "Read-only when", empty: "Only the Read-only switch applies." },
];

function NumberRule({ label, name, field, column, onReplace, disabled, integer }: {
  label: string;
  name: "min" | "max" | "min_length" | "max_length";
  field: FormField;
  column: ColumnDTO | undefined;
  onReplace: (f: FormField) => void;
  disabled: boolean;
  integer?: boolean;
}) {
  const current = field.rules?.[name];
  const [text, setText] = React.useState(typeof current === "number" ? String(current) : "");
  const [error, setError] = React.useState<string | null>(null);
  const id = `rule-${name}`;
  function change(next: string) {
    setText(next);
    if (next.trim() === "") {
      setError(null);
      // Clearing a rule never loosens the column's own (the server still applies it).
      onReplace(withRule(field, name, undefined));
      return;
    }
    const n = ruleNumber(next);
    if (n === null || (integer && !Number.isInteger(n))) return setError(integer ? "Enter a whole number" : "Enter a number");
    if (integer && n < 0) return setError("Can't be negative");
    const other = field.rules?.[name === "min" ? "max" : name === "max" ? "min" : name === "min_length" ? "max_length" : "min_length"];
    const otherN = ruleNumber(other);
    if (otherN !== null && (name === "min" || name === "min_length" ? n > otherN : n < otherN)) {
      return setError(name.startsWith("min") ? "Can't be above the maximum" : "Can't be below the minimum");
    }
    const candidate = withRule(field, name, n);
    if (column && looseningRules(candidate, column).includes(name)) {
      return setError(`Looser than the column's ${name.replace("_", " ")}; a form can only tighten it`);
    }
    setError(null);
    onReplace(candidate);
  }
  return (
    <Field label={label} htmlFor={id} error={error}>
      <Input id={id} inputMode="decimal" value={text} disabled={disabled} onChange={(e) => change(e.target.value)} aria-invalid={error !== null} />
    </Field>
  );
}

function OptionsRules({ field, onReplace, disabled }: { field: FormField; onReplace: (f: FormField) => void; disabled: boolean }) {
  const options = (Array.isArray(field.rules?.options) ? field.rules.options : []) as { value: unknown; label?: string }[];
  const set = (next: typeof options) => onReplace(withRule(field, "options", next));
  return (
    <div className="space-y-1.5" data-testid="options-editor">
      <span className="text-xs font-medium text-muted-foreground">Options</span>
      {options.map((o, i) => (
        <div key={i} className="flex gap-1">
          <Input aria-label={`Option ${i + 1} value`} value={String(o.value ?? "")} disabled={disabled} onChange={(e) => set(options.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)))} />
          <Input aria-label={`Option ${i + 1} label`} value={o.label ?? ""} disabled={disabled} onChange={(e) => set(options.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)))} />
          <Button size="icon-sm" variant="ghost" aria-label={`Remove option ${i + 1}`} disabled={disabled || options.length <= 1} onClick={() => set(options.filter((_, j) => j !== i))}>
            <XIcon />
          </Button>
        </div>
      ))}
      <Button size="sm" variant="ghost" disabled={disabled} onClick={() => set([...options, { value: `option_${options.length + 1}`, label: `Option ${options.length + 1}` }])}>
        <PlusIcon /> Add option
      </Button>
    </div>
  );
}

type PanelOptions = ReturnType<typeof panelOptions>;
type PanelSourceRule = { kind?: string; column?: string; view?: string; action?: string; show?: Record<string, string> };

function PickOne({ id, label, value, choices, disabled, onChange }: { id: string; label: string; value: string; choices: { value: string; label: string }[]; disabled: boolean; onChange: (v: string) => void }) {
  return (
    <Field label={label} htmlFor={id}>
      <Select value={value} disabled={disabled} onValueChange={onChange}>
        <SelectTrigger id={id} className="w-full"><SelectValue placeholder="Choose…" /></SelectTrigger>
        <SelectContent>{choices.map((c) => <SelectItem key={c.value} value={c.value}>{c.label}</SelectItem>)}</SelectContent>
      </Select>
    </Field>
  );
}

/** A panel's source (link column, `step_form` view or form action), the columns it shows and whether it has a Refresh button. */
function PanelRules({ field, options, onReplace, disabled }: { field: FormField; options: PanelOptions; onReplace: (f: FormField) => void; disabled: boolean }) {
  const source = (field.rules?.source ?? {}) as PanelSourceRule;
  const setSource = (next: PanelSourceRule) => onReplace(withRule(field, "source", next));
  const columns = Array.isArray(field.rules?.columns) ? (field.rules.columns as string[]) : [];
  const show = Object.entries(source.show ?? {});
  const setShow = (next: [string, string][]) => setSource({ ...source, show: Object.fromEntries(next) });
  return (
    <div className="space-y-3" data-testid="panel-rules">
      <PickOne
        id="fi-panel-kind"
        label="Reads from"
        value={source.kind ?? ""}
        disabled={disabled}
        choices={[{ value: "link", label: "A linked record" }, { value: "view", label: "A related view" }, { value: "action", label: "An action result" }]}
        onChange={(kind) => setSource(kind === "link" ? { kind, column: "" } : kind === "view" ? { kind, view: "" } : { kind: "action", action: "", show: {} })}
      />
      {source.kind === "link" && (
        <PickOne id="fi-panel-column" label="Link column" value={source.column ?? ""} disabled={disabled} choices={options.linkColumns.map((c) => ({ value: c.key, label: c.label }))} onChange={(column) => setSource({ kind: "link", column })} />
      )}
      {source.kind === "view" && (
        <PickOne id="fi-panel-view" label="Related view (placed on the form step)" value={source.view ?? ""} disabled={disabled} choices={options.views.map((v) => ({ value: v.key, label: v.label }))} onChange={(view) => setSource({ kind: "view", view })} />
      )}
      {source.kind === "action" && (
        <>
          <PickOne id="fi-panel-action" label="Action" value={source.action ?? ""} disabled={disabled} choices={options.actions.map((a) => ({ value: a.id, label: a.label }))} onChange={(action) => setSource({ ...source, kind: "action", action, show: source.show ?? {} })} />
          <div className="space-y-1.5" data-testid="panel-show">
            <span className="text-xs font-medium text-muted-foreground">Shows (label → result path)</span>
            {show.map(([label, path], i) => (
              <div key={i} className="flex gap-1">
                <Input aria-label={`Row ${i + 1} label`} value={label} disabled={disabled} onChange={(e) => setShow(show.map((r, j) => (j === i ? [e.target.value, r[1]] : r)))} />
                <Input aria-label={`Row ${i + 1} path`} value={path} disabled={disabled} onChange={(e) => setShow(show.map((r, j) => (j === i ? [r[0], e.target.value] : r)))} />
                <Button size="icon-sm" variant="ghost" aria-label={`Remove row ${i + 1}`} disabled={disabled} onClick={() => setShow(show.filter((_, j) => j !== i))}><XIcon /></Button>
              </div>
            ))}
            <Button size="sm" variant="ghost" disabled={disabled} onClick={() => setShow([...show, [`Row ${show.length + 1}`, ""]])}><PlusIcon /> Add row</Button>
          </div>
        </>
      )}
      {source.kind === "link" && (
        <Field label="Columns to show" htmlFor="fi-panel-columns" help="Comma-separated column keys of the linked table; empty shows its default columns.">
          <Input id="fi-panel-columns" value={columns.join(", ")} disabled={disabled} onChange={(e) => onReplace(withRule(field, "columns", e.target.value.split(",").map((c) => c.trim()).filter(Boolean).length ? e.target.value.split(",").map((c) => c.trim()).filter(Boolean) : undefined))} />
        </Field>
      )}
      <Field label="Refresh button" htmlFor="fi-panel-refresh">
        <Switch id="fi-panel-refresh" checked={field.rules?.refresh === true} disabled={disabled} onCheckedChange={(v) => onReplace(withRule(field, "refresh", v || undefined))} />
      </Field>
    </div>
  );
}

/** A photo checklist's comparison with an earlier step: the status column and the steps whose checklist is shown. */
function CompareRules({ field, options, onReplace, disabled }: { field: FormField; options: PanelOptions; onReplace: (f: FormField) => void; disabled: boolean }) {
  const compare = field.rules?.compare as { from: "step"; statusColumn: string; steps: string[] } | undefined;
  return (
    <div className="space-y-3" data-testid="compare-rules">
      <Field label="Compare with an earlier step" htmlFor="fi-compare">
        <Switch id="fi-compare" checked={compare !== undefined} disabled={disabled} onCheckedChange={(v) => onReplace(withRule(field, "compare", v ? { from: "step", statusColumn: options.statusColumns[0]?.key ?? "", steps: [] } : undefined))} />
      </Field>
      {compare && (
        <>
          <PickOne id="fi-compare-status" label="Status column" value={compare.statusColumn} disabled={disabled} choices={options.statusColumns.map((c) => ({ value: c.key, label: c.label }))} onChange={(statusColumn) => onReplace(withRule(field, "compare", { ...compare, statusColumn }))} />
          <Field label="Steps" htmlFor="fi-compare-steps" help="Comma-separated step keys; the latest run that went through one of them.">
            <Input id="fi-compare-steps" value={compare.steps.join(", ")} disabled={disabled} onChange={(e) => onReplace(withRule(field, "compare", { ...compare, steps: e.target.value.split(",").map((c) => c.trim()).filter(Boolean) }))} />
          </Field>
        </>
      )}
    </div>
  );
}

export function FieldInspector({ field, column, columnMissing, tableFailed = false, editable, takenKeys, formPaths = [], panel, onReplace, onRename, onFormulaValidity }: {
  field: FormField;
  column: ColumnDTO | undefined;
  columnMissing: boolean;
  /** The table could not be loaded: the binding can't be checked, so the field is locked. */
  tableFailed?: boolean;
  editable: boolean;
  takenKeys: readonly string[];
  /** The form's fields as `form.<key>` paths, for the logic conditions. */
  formPaths?: ConditionPath[];
  /** What a panel or a checklist comparison can point at in the form's table. */
  panel?: PanelOptions;
  onReplace: (f: FormField) => void;
  onRename: (key: string) => void;
  /** false while the computed formula's text does not parse (its edit is held back, so the draft would keep the old formula). */
  onFormulaValidity?: (valid: boolean) => void;
}) {
  const bound = field.column !== undefined;
  const [key, setKey] = React.useState(field.key);
  const keyError = key === field.key ? null : !KEY_RE.test(key) ? "Lowercase letters, digits and _" : takenKeys.includes(key) ? "Another field has this key" : null;
  const patch = (p: Partial<FormField>) => onReplace({ ...field, ...p });
  const requiredLocked = column !== undefined && !canLoosen(field, column, "required");
  const isOptions = field.type === "select" || field.type === "multiselect";
  const bindingText = tableFailed ? `Table unavailable (column ${field.column})` : columnMissing ? `Column ${field.column} no longer exists` : `Fills column ${field.column}`;
  return (
    <div className="space-y-3" data-testid="field-inspector">
      {/* the panel's widen / hide buttons sit over this row's right end: keep the text clear of them (36px, 72px below xl, 96px on touch) and cut a long binding with a title */}
      <div className="flex items-center justify-between gap-2 pr-9 max-xl:pr-[4.5rem] pointer-coarse:pr-24">
        <h3 className={cn("shrink-0", sectionTitleClass)}>{typeLabel(field.type)}</h3>
        {bound ? (
          <span className="min-w-0 truncate text-xs text-muted-foreground" data-testid="inspector-binding" title={bindingText}>
            {bindingText}
          </span>
        ) : (
          <span className="text-xs text-muted-foreground" data-testid="inspector-binding">Run-local</span>
        )}
      </div>
      <Field label="Label" htmlFor="fi-label">
        <Input id="fi-label" value={field.label ?? ""} disabled={!editable} onChange={(e) => patch({ label: e.target.value })} />
      </Field>
      <Field label="Key" htmlFor="fi-key" error={keyError} help={bound ? "A bound field keeps its column's key." : undefined}>
        <Input
          id="fi-key"
          value={key}
          disabled={!editable || bound}
          onChange={(e) => setKey(e.target.value)}
          onBlur={() => (keyError === null && key !== field.key ? onRename(key) : setKey(field.key))}
        />
      </Field>
      <Field label="Help text" htmlFor="fi-help">
        <Input id="fi-help" value={field.help ?? ""} disabled={!editable} onChange={(e) => patch({ help: e.target.value || undefined })} />
      </Field>
      <Field label="Width" htmlFor="fi-width">
        <Select value={field.width ?? "full"} disabled={!editable} onValueChange={(v) => patch({ width: v as FormField["width"] })}>
          <SelectTrigger id="fi-width" className="w-full"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="full">Full</SelectItem>
            <SelectItem value="half">Half</SelectItem>
            <SelectItem value="third">Third</SelectItem>
          </SelectContent>
        </Select>
      </Field>
      <Field label="Required" htmlFor="fi-required" help={requiredLocked ? "The column is required, so the field is too." : undefined}>
        <Switch id="fi-required" checked={field.required === true || requiredLocked} disabled={!editable || requiredLocked} onCheckedChange={(v) => patch({ required: v })} />
      </Field>
      <Field label="Read-only" htmlFor="fi-readonly">
        <Switch id="fi-readonly" checked={field.read_only === true} disabled={!editable} onCheckedChange={(v) => patch({ read_only: v || undefined })} />
      </Field>
      {NUMERIC_TYPES.has(field.type) && (
        <div className="grid grid-cols-2 gap-2" data-testid="numeric-rules">
          <NumberRule label="Min" name="min" field={field} column={column} onReplace={onReplace} disabled={!editable} />
          <NumberRule label="Max" name="max" field={field} column={column} onReplace={onReplace} disabled={!editable} />
        </div>
      )}
      {TEXT_TYPES.has(field.type) && (
        <div className="grid grid-cols-2 gap-2" data-testid="length-rules">
          <NumberRule label="Min length" name="min_length" field={field} column={column} onReplace={onReplace} disabled={!editable} integer />
          <NumberRule label="Max length" name="max_length" field={field} column={column} onReplace={onReplace} disabled={!editable} integer />
        </div>
      )}
      {isOptions && !bound && <OptionsRules field={field} onReplace={onReplace} disabled={!editable} />}
      {isOptions && bound && <p className="text-xs text-muted-foreground">Options come from the column.</p>}
      {field.type === "panel" && panel && <PanelRules field={field} options={panel} onReplace={onReplace} disabled={!editable} />}
      {field.type === "photo_checklist" && panel && <CompareRules field={field} options={panel} onReplace={onReplace} disabled={!editable} />}
      {field.type === "computed" && field.rules?.function === undefined && (
        <Field label="Formula" htmlFor="fi-expression" help="Reads the form's fields as form.<key>; may call a rule.">
          <FormulaField id="fi-expression" label="Computed formula" value={field.rules?.expression ?? null} disabled={!editable} placeholder="form.km * form.rate" onValidity={onFormulaValidity} onChange={(expr) => onReplace(withRule(field, "expression", expr ?? undefined))} />
        </Field>
      )}
      <section className="space-y-3 border-t pt-3" data-testid="field-logic">
        <h4 className={sectionTitleClass}>Logic</h4>
        {LOGIC.filter((l) => l.name === "visible_if" || (field.type !== "display" && field.type !== "group" && field.type !== "computed" && field.type !== "panel")).map((l) => (
          <Field key={l.name} label={l.label}>
            <RuleConditionEditor value={field[l.name] ?? null} onChange={(v) => onReplace(withLogic(field, l.name, v))} fields={formPaths.filter((p) => p.path !== `form.${field.key}`)} allowCustomPath disabled={!editable} emptyText={l.empty} />
          </Field>
        ))}
      </section>
      {!editable && <p className="text-xs text-muted-foreground">Read-only version.</p>}
    </div>
  );
}

/** A section's settings: its title and whether it starts collapsed (shown closed, as a group the person can open). */
export function SectionInspector({ section, editable, onChange }: { section: FormSection; editable: boolean; onChange: (patch: { title?: string; collapsed?: boolean }) => void }) {
  return (
    <div className="space-y-3" data-testid="section-inspector">
      <h3 className={sectionTitleClass}>Section</h3>
      <Field label="Title" htmlFor="si-title">
        <Input id="si-title" value={section.title} disabled={!editable} onChange={(e) => onChange({ title: e.target.value })} />
      </Field>
      <Field label="Start collapsed" htmlFor="si-collapsed" help="Shown closed, as a group the person can open. It opens by itself when it holds a required empty field or an error.">
        <Switch id="si-collapsed" checked={section.collapsed === true} disabled={!editable} onCheckedChange={(v) => onChange({ collapsed: v })} />
      </Field>
    </div>
  );
}
