"use client";

// A "field · operator · value" row editor that reads and writes JSONLogic:
//   one row            {"==": [{"var": "record.context.hub"}, "bengaluru"]}
//   several rows       {"and" | "or": [row, row, …]}
//   unary rows         {"!!": {"var": path}} (is filled) / {"!": {"var": path}} (is empty)
//   field references   the right side may be another path: {"==": [{"var": "record.context.hub"}, {"var": "actor.attributes.hub"}]}
//   contains           {"in": [<value or ref>, {"var": path}]} ("record.assignees contains actor.id")
//   length             {">=": [{"length": {"var": path}}, 6]} (the "len" toggle: compare a text's / list's length)
// Anything else (nested logic, other operators) falls back to a raw JSON editor.
// Generic over the root: the form builder passes `form.<key>` paths, the access scope editor passes
// `record.*` / `actor.*` paths.
import * as React from "react";
import { PlusIcon, XIcon } from "lucide-react";
import { cn } from "@wb/ui/lib/utils";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { JsonEditor } from "./json-editor";

export type ConditionPath = { path: string; label?: string };
export type ConditionPreset = { label: string; value: unknown };

const CMP_OPS = ["==", "!=", ">", ">=", "<", "<=", "in", "contains"] as const;
const UNARY_OPS = ["is_filled", "is_empty"] as const;
const OPS = [...CMP_OPS, ...UNARY_OPS] as const;
type Op = (typeof OPS)[number];

const OP_LABELS: Record<Op, string> = {
  "==": "is",
  "!=": "is not",
  ">": ">",
  ">=": "≥",
  "<": "<",
  "<=": "≤",
  in: "is one of",
  contains: "contains",
  is_filled: "is filled",
  is_empty: "is empty",
};

type Operand = { kind: "value"; value: unknown } | { kind: "ref"; path: string };
type Row = { left: string; op: Op; right: Operand; /** compare the left value's length */ len?: boolean };

function varPath(v: unknown): string | null {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return null;
  const keys = Object.keys(v as Record<string, unknown>);
  if (keys.length !== 1 || keys[0] !== "var") return null;
  const p = (v as Record<string, unknown>).var;
  return typeof p === "string" && p !== "" ? p : null;
}

/** {"length": {"var": p}} or {"length": [{"var": p}]} → p */
function lengthPath(v: unknown): string | null {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return null;
  const keys = Object.keys(v as Record<string, unknown>);
  if (keys.length !== 1 || keys[0] !== "length") return null;
  const arg = (v as Record<string, unknown>).length;
  if (Array.isArray(arg)) return arg.length === 1 ? varPath(arg[0]) : null;
  return varPath(arg);
}

const LEN_OPS = new Set<Op>(["==", "!=", ">", ">=", "<", "<="]);

function isLiteral(v: unknown) {
  return v === null || typeof v !== "object" || Array.isArray(v);
}

function parseRow(v: unknown, refPrefixes: string[]): Row | null {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return null;
  const keys = Object.keys(v as Record<string, unknown>);
  if (keys.length !== 1) return null;
  const op = keys[0];
  const raw = (v as Record<string, unknown>)[op];

  if (op === "!!" || op === "!") {
    if (Array.isArray(raw) && raw.length !== 1) return null;
    const left = varPath(Array.isArray(raw) ? raw[0] : raw);
    if (!left) return null;
    return { left, op: op === "!!" ? "is_filled" : "is_empty", right: { kind: "value", value: undefined } };
  }
  if (!Array.isArray(raw) || raw.length !== 2) return null;
  const [a, b] = raw;
  const aPath = varPath(a);
  const bPath = varPath(b);

  if (op === "in") {
    const isRef = (p: string | null) => !!p && refPrefixes.some((pre) => p === pre || p.startsWith(pre));
    // "<list field> contains <value | ref>": {"in": [x, {"var": list}]} where x is a literal or an actor-side ref.
    if (bPath && (isLiteral(a) && !Array.isArray(a) ? true : isRef(aPath) && !isRef(bPath))) {
      if (aPath) return { left: bPath, op: "contains", right: { kind: "ref", path: aPath } };
      return { left: bPath, op: "contains", right: { kind: "value", value: a } };
    }
    if (aPath && Array.isArray(b)) return { left: aPath, op: "in", right: { kind: "value", value: b } };
    if (aPath && bPath) return { left: aPath, op: "in", right: { kind: "ref", path: bPath } };
    return null;
  }
  const lenPath = lengthPath(a);
  if (lenPath && LEN_OPS.has(op as Op)) {
    if (bPath) return { left: lenPath, op: op as Op, right: { kind: "ref", path: bPath }, len: true };
    if (b !== null && typeof b === "object") return null;
    return { left: lenPath, op: op as Op, right: { kind: "value", value: b }, len: true };
  }
  if (!(CMP_OPS as readonly string[]).includes(op) || !aPath) return null;
  if (bPath) return { left: aPath, op: op as Op, right: { kind: "ref", path: bPath } };
  if (b !== null && typeof b === "object" && !Array.isArray(b)) return null;
  return { left: aPath, op: op as Op, right: { kind: "value", value: b } };
}

/** null = no condition; undefined = not representable as rows. */
function parseRows(value: unknown, refPrefixes: string[]): { rows: Row[]; combinator: "and" | "or" } | undefined {
  if (value === null || value === undefined) return { rows: [], combinator: "and" };
  const single = parseRow(value, refPrefixes);
  if (single) return { rows: [single], combinator: "and" };
  if (typeof value === "object" && !Array.isArray(value)) {
    const keys = Object.keys(value as Record<string, unknown>);
    if (keys.length === 1 && (keys[0] === "and" || keys[0] === "or")) {
      const arr = (value as Record<string, unknown>)[keys[0]];
      if (Array.isArray(arr) && arr.length > 0) {
        const rows = arr.map((x) => parseRow(x, refPrefixes));
        if (rows.every((r): r is Row => r !== null)) return { rows, combinator: keys[0] as "and" | "or" };
      }
    }
  }
  return undefined;
}

function operandLogic(o: Operand) {
  return o.kind === "ref" ? { var: o.path } : o.value;
}

function buildLogic(rows: Row[], combinator: "and" | "or"): unknown {
  const conds = rows
    .filter((r) => r.left.trim() !== "")
    .map((r) => {
      if (r.op === "is_filled") return { "!!": { var: r.left } };
      if (r.op === "is_empty") return { "!": { var: r.left } };
      if (r.op === "contains") return { in: [operandLogic(r.right), { var: r.left }] };
      const left = r.len && LEN_OPS.has(r.op) ? { length: { var: r.left } } : { var: r.left };
      return { [r.op]: [left, operandLogic(r.right)] };
    });
  if (conds.length === 0) return null;
  return conds.length === 1 ? conds[0] : { [combinator]: conds };
}

function parseScalar(text: string): unknown {
  if (text === "true") return true;
  if (text === "false") return false;
  if (text.trim() !== "" && !Number.isNaN(Number(text))) return Number(text);
  return text;
}
function scalarText(v: unknown): string {
  if (v === null || v === undefined) return "";
  return typeof v === "string" ? v : JSON.stringify(v);
}
function listText(v: unknown): string {
  return Array.isArray(v) ? v.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(", ") : "";
}
function parseList(text: string): unknown[] {
  return text
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map(parseScalar);
}

// Buffered so typing "a, b" isn't re-split under the cursor on every keystroke.
function BufferedInput({
  value,
  onCommit,
  ...props
}: { value: string; onCommit: (text: string) => void } & Omit<React.ComponentProps<typeof Input>, "value" | "onChange">) {
  const [text, setText] = React.useState(value);
  const [seen, setSeen] = React.useState(value);
  if (seen !== value) {
    setSeen(value);
    setText(value);
  }
  return (
    <Input
      {...props}
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => text !== value && onCommit(text)}
      onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
    />
  );
}

export function ConditionEditor({
  value,
  onChange,
  fields,
  refs = [],
  allowCustomPath = false,
  presets = [],
  disabled,
  emptyText = "No condition: always true.",
  className,
}: {
  value: unknown;
  onChange: (value: unknown | null) => void;
  /** Paths offered on the left (and in the value's "field" mode when `refs` is empty). */
  fields: ConditionPath[];
  /** Paths offered on the right side as references (e.g. actor.id, actor.attributes.hub). Empty = values only. */
  refs?: ConditionPath[];
  /** Let people type any path (e.g. record.context.anything). */
  allowCustomPath?: boolean;
  /** One-click conditions shown above the rows. */
  presets?: ConditionPreset[];
  disabled?: boolean;
  emptyText?: string;
  className?: string;
}) {
  const uid = React.useId();
  const refPrefixes = React.useMemo(() => {
    const roots = new Set(refs.map((r) => r.path.split(".")[0]));
    return [...roots].map((r) => r + ".").concat([...roots]);
  }, [refs]);
  const parsed = parseRows(value, refPrefixes);
  const [jsonMode, setJsonMode] = React.useState(parsed === undefined);
  const [rows, setRows] = React.useState<Row[]>(parsed?.rows ?? []);
  const [combinator, setCombinator] = React.useState<"and" | "or">(parsed?.combinator ?? "and");

  // Re-sync when the value changes from outside (a preset, another editor, a reload).
  const valueJson = JSON.stringify(value ?? null);
  const [lastJson, setLastJson] = React.useState(valueJson);
  if (valueJson !== lastJson) {
    setLastJson(valueJson);
    const p = parseRows(value, refPrefixes);
    if (p === undefined) setJsonMode(true);
    else {
      setRows(p.rows);
      setCombinator(p.combinator);
    }
  }

  function commit(nextRows: Row[], nextCombinator: "and" | "or") {
    setRows(nextRows);
    setCombinator(nextCombinator);
    const logic = buildLogic(nextRows, nextCombinator);
    setLastJson(JSON.stringify(logic ?? null));
    onChange(logic);
  }
  const update = (i: number, patch: Partial<Row>) => commit(rows.map((r, x) => (x === i ? { ...r, ...patch } : r)), combinator);

  const leftList = `${uid}-left`;
  const refList = `${uid}-refs`;

  const presetBar = presets.length > 0 && !disabled && (
    <div className="flex flex-wrap items-center gap-1">
      <span className="text-xs text-muted-foreground">Presets:</span>
      {presets.map((p) => (
        <Button
          key={p.label}
          type="button"
          size="xs"
          variant="outline"
          onClick={() => {
            const next = parseRows(p.value, refPrefixes);
            setJsonMode(next === undefined);
            if (next) {
              setRows(next.rows);
              setCombinator(next.combinator);
            }
            setLastJson(JSON.stringify(p.value ?? null));
            onChange(p.value);
          }}
        >
          {p.label}
        </Button>
      ))}
    </div>
  );

  if (jsonMode) {
    const tooComplex = parseRows(value, refPrefixes) === undefined;
    return (
      <div className={cn("space-y-1.5", className)}>
        {presetBar}
        {tooComplex && (
          <p className="text-xs text-muted-foreground" data-condition-json-note>
            Raw JSONLogic: this condition uses logic the row editor can&apos;t show (nested groups, or operators like
            arithmetic).
          </p>
        )}
        <JsonEditor
          value={value ?? null}
          onCommit={(v) => {
            setLastJson(JSON.stringify(v ?? null));
            onChange(v);
          }}
          disabled={disabled}
          rows={3}
          placeholder={'{"==": [{"var": "path"}, "value"]}'}
        />
        {!disabled && (
          <Button
            type="button"
            variant="link"
            size="xs"
            className="h-auto px-0"
            onClick={() => {
              const p = parseRows(value, refPrefixes);
              if (p) {
                setRows(p.rows);
                setCombinator(p.combinator);
                setJsonMode(false);
              }
            }}
            disabled={tooComplex}
            title={tooComplex ? "This condition is too complex for rows" : undefined}
          >
            Edit as rows
          </Button>
        )}
      </div>
    );
  }

  return (
    <div className={cn("space-y-1.5", className)}>
      {presetBar}
      <datalist id={leftList}>
        {fields.map((f) => (
          <option key={f.path} value={f.path}>
            {f.label}
          </option>
        ))}
      </datalist>
      <datalist id={refList}>
        {(refs.length ? refs : fields).map((f) => (
          <option key={f.path} value={f.path}>
            {f.label}
          </option>
        ))}
      </datalist>
      {rows.length === 0 && <p className="text-xs text-muted-foreground">{emptyText}</p>}
      {rows.length > 1 && (
        <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
          Match
          <Select value={combinator} disabled={disabled} onValueChange={(v) => commit(rows, v as "and" | "or")}>
            <SelectTrigger size="sm" className="h-6 px-1.5 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="and">all</SelectItem>
              <SelectItem value="or">any</SelectItem>
            </SelectContent>
          </Select>
          of these
        </div>
      )}
      {rows.map((r, i) => {
        const unary = r.op === "is_filled" || r.op === "is_empty";
        return (
          <div key={i} className="flex flex-wrap items-center gap-1">
            {allowCustomPath ? (
              <BufferedInput
                list={leftList}
                value={r.left}
                disabled={disabled}
                placeholder="path"
                className="h-7 w-44 flex-1 font-mono text-xs md:text-xs"
                onCommit={(t) => update(i, { left: t.trim() })}
              />
            ) : (
              <Select value={r.left || undefined} disabled={disabled} onValueChange={(v) => update(i, { left: v })}>
                <SelectTrigger size="sm" className="h-7 max-w-44 min-w-24 text-xs" aria-label={`Field, row ${i + 1}`}>
                  <SelectValue placeholder="field" />
                </SelectTrigger>
                <SelectContent>
                  {r.left && !fields.some((f) => f.path === r.left) && <SelectItem value={r.left}>{r.left}</SelectItem>}
                  {fields.map((f) => (
                    <SelectItem key={f.path} value={f.path}>
                      {f.label ?? f.path}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
            {LEN_OPS.has(r.op) && (
              <Button
                type="button"
                size="xs"
                variant={r.len ? "secondary" : "ghost"}
                disabled={disabled}
                aria-pressed={!!r.len}
                title="Compare the length (characters of a text, items of a list)"
                className={cn("h-7 px-1.5 text-xs", !r.len && "text-muted-foreground")}
                onClick={() => update(i, { len: !r.len })}
                data-condition-len
              >
                {r.len ? "length" : "len"}
              </Button>
            )}
            <Select
              value={r.op}
              disabled={disabled}
              onValueChange={(v) => {
                const op = v as Op;
                const right: Operand =
                  op === "is_filled" || op === "is_empty"
                    ? { kind: "value", value: undefined }
                    : op === "in" && r.right.kind === "value" && !Array.isArray(r.right.value)
                      ? { kind: "value", value: r.right.value === undefined || r.right.value === "" ? [] : [r.right.value] }
                      : op !== "in" && r.right.kind === "value" && Array.isArray(r.right.value)
                        ? { kind: "value", value: r.right.value[0] ?? "" }
                        : r.right;
                update(i, { op, right, len: LEN_OPS.has(op) ? r.len : undefined });
              }}
            >
              <SelectTrigger size="sm" className="h-7 text-xs" aria-label={`Operator, row ${i + 1}`}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {OPS.map((op) => (
                  <SelectItem key={op} value={op}>
                    {OP_LABELS[op]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {!unary && refs.length > 0 && (
              <Select
                value={r.right.kind}
                disabled={disabled}
                onValueChange={(k) =>
                  update(i, {
                    right: k === "ref" ? { kind: "ref", path: refs[0]?.path ?? "" } : { kind: "value", value: r.op === "in" ? [] : "" },
                  })
                }
              >
                <SelectTrigger size="sm" className="h-7 text-xs" title="Compare with a value or with another field">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="value">value</SelectItem>
                  <SelectItem value="ref">field</SelectItem>
                </SelectContent>
              </Select>
            )}
            {!unary &&
              (r.right.kind === "ref" ? (
                <BufferedInput
                  list={refList}
                  value={r.right.path}
                  disabled={disabled}
                  placeholder="actor.attributes.hub"
                  className="h-7 w-44 flex-1 font-mono text-xs md:text-xs"
                  onCommit={(t) => update(i, { right: { kind: "ref", path: t.trim() } })}
                />
              ) : r.op === "in" ? (
                <BufferedInput
                  value={listText(r.right.value)}
                  disabled={disabled}
                  placeholder="a, b, c"
                  className="h-7 w-36 flex-1 text-xs md:text-xs"
                  onCommit={(t) => update(i, { right: { kind: "value", value: parseList(t) } })}
                />
              ) : (
                <BufferedInput
                  value={scalarText(r.right.value)}
                  disabled={disabled}
                  placeholder="value"
                  className="h-7 w-32 flex-1 text-xs md:text-xs"
                  onCommit={(t) => update(i, { right: { kind: "value", value: parseScalar(t) } })}
                />
              ))}
            {!disabled && (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label="Remove condition"
                onClick={() => commit(rows.filter((_, x) => x !== i), combinator)}
              >
                <XIcon />
              </Button>
            )}
          </div>
        );
      })}
      {!disabled && (
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={() =>
              commit(
                [...rows, { left: allowCustomPath ? "" : (fields[0]?.path ?? ""), op: "==", right: { kind: "value", value: "" } }],
                combinator,
              )
            }
          >
            <PlusIcon />
            Condition
          </Button>
          <Button type="button" variant="link" size="xs" className="h-auto px-0 text-muted-foreground" onClick={() => setJsonMode(true)}>
            Edit JSON
          </Button>
        </div>
      )}
    </div>
  );
}
