"use client";

// The decision table as a plain grid: hit-policy select, input and output headers (name, expression or type), one row per
// rule with cell text such as `>= 2000` (see `cell-text`), an optional default row, add and remove for rows and columns.
// Problems at `/rows/N...` (from `validateRule`, which runs `checkTable`: unreachable rows, gaps with an example) show
// under their row. Cell text stays local while it does not parse; the body only receives parsed cells.
import * as React from "react";
import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import type { CellTest, DecisionTableBody, Problem, RuleParamDecl, RuleType } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@wb/ui/components/table";
import { isTableShape, padTo } from "./table-shape";
import { parseCell, parseValue, printCell, printValue } from "./cell-text";

const SCALARS = ["number", "currency", "text", "boolean", "date", "datetime"] as const;
type Scalar = (typeof SCALARS)[number];

/** A well-formed table from whatever the body holds, or null when it is not a table at all. */
function asTable(body: unknown): DecisionTableBody | null {
  return isTableShape(body) ? (body as DecisionTableBody) : null;
}

const blank = (t: RuleType): unknown => (t === "number" || t === "currency" ? 0 : t === "boolean" ? false : "");
const unique = (base: string, taken: string[]) => {
  let n = taken.length + 1;
  while (taken.includes(`${base}_${n}`)) n++;
  return `${base}_${n}`;
};
const underRow = (ps: Problem[], r: number) => ps.filter((p) => p.path === `/rows/${r}` || p.path?.startsWith(`/rows/${r}/`));

/** A text field that parses on every change and pushes only what parses; it re-syncs when the value changes from elsewhere. */
function TextCell<T>({
  value, print, parse, onCommit, disabled, label, testId, mono = true,
}: {
  value: T;
  print: (v: T) => string;
  parse: (text: string) => { ok: true; value: T } | { ok: false; message: string };
  onCommit: (v: T) => void;
  disabled: boolean;
  label: string;
  testId?: string;
  mono?: boolean;
}) {
  const canonical = print(value);
  const [text, setText] = React.useState(canonical);
  // The error is shown when the cell loses focus, not on every keystroke of a half-typed test; it clears as soon as the text parses.
  const [error, setError] = React.useState<string | null>(null);
  const errorId = React.useId();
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
        aria-describedby={error ? errorId : undefined}
        data-testid={testId}
        className={`h-8 min-w-28 ${mono ? "font-mono text-xs" : "text-xs"} ${error ? "border-destructive" : ""}`}
        onChange={(e) => {
          setText(e.target.value);
          const r = parse(e.target.value);
          if (!r.ok) return;
          setError(null);
          last.current = print(r.value);
          onCommit(r.value);
        }}
        onBlur={(e) => {
          const r = parse(e.target.value);
          setError(r.ok ? null : r.message);
        }}
        onKeyDown={(e) => {
          if (e.key !== "Enter") return;
          const r = parse(e.currentTarget.value);
          setError(r.ok ? null : r.message);
        }}
      />
      {error && <p id={errorId} role="status" className="mt-0.5 max-w-48 text-xs text-destructive">{error}</p>}
    </div>
  );
}

function ProblemCells({ list, testId, colSpan }: { list: Problem[]; testId: string; colSpan: number }) {
  if (list.length === 0) return null;
  return (
    <TableRow data-testid={testId}>
      <TableCell colSpan={colSpan} className="py-1">
        {list.map((p, i) => (
          <p key={i} role={p.level === "error" ? "alert" : "status"} className={`text-xs ${p.level === "error" ? "text-destructive" : "text-warning-foreground"}`}>
            {p.message}
          </p>
        ))}
      </TableCell>
    </TableRow>
  );
}

export function DecisionTableEditor({
  body, params, problems, editable, onChange,
}: {
  body: unknown;
  params: Record<string, RuleParamDecl>;
  problems: Problem[];
  editable: boolean;
  onChange: (body: unknown) => void;
}) {
  const table = asTable(body);
  // Bumped on every row or column removal so cells (and any pending invalid text) remount instead of shifting.
  const [structure, setStructure] = React.useState(0);
  const bump = () => setStructure((n) => n + 1);
  // A move remounts only the two rows it swapped (their pending invalid text must not follow the wrong row), then puts focus back on the moved row's button.
  const [moved, setMoved] = React.useState<Record<number, number>>({});
  const grid = React.useRef<HTMLDivElement>(null);
  const refocus = React.useRef<{ row: number; dir: -1 | 1 } | null>(null);
  React.useEffect(() => {
    const f = refocus.current;
    if (!f) return;
    refocus.current = null;
    const pick = (d: -1 | 1) => grid.current?.querySelector<HTMLButtonElement>(`[data-testid="rule-table-${d < 0 ? "up" : "down"}-${f.row}"]`);
    const same = pick(f.dir);
    (same && !same.disabled ? same : pick(f.dir === -1 ? 1 : -1))?.focus();
  }, [moved]);
  const names = React.useMemo(() => Object.keys(params), [params]);
  // The body as of the latest render, so an Undo can tell whether the table changed again since the removal.
  const latest = React.useRef(body);
  React.useEffect(() => {
    latest.current = body;
  });
  // Undo toasts belong to this editor: they go when it unmounts (another rule, a tab change).
  const toasts = React.useRef(new Set<string | number>());
  React.useEffect(() => {
    const open = toasts.current;
    return () => open.forEach((id) => toast.dismiss(id));
  }, []);
  if (table === null) {
    return (
      <p data-testid="rule-table-grid" className="rounded-md border border-dashed p-4 text-sm text-muted-foreground">
        This body is not a decision table. Fix it on the JSON tab.
      </p>
    );
  }
  const set = (patch: Partial<DecisionTableBody>) => onChange({ ...table, ...patch });
  // A removal is one step with an Undo that puts the whole previous table back, unless the table has changed again since.
  const removal = (what: string, patch: Partial<DecisionTableBody>) => {
    if (!editable) return;
    const after = { ...table, ...patch };
    bump();
    onChange(after);
    const id = toast(`Removed ${what}`, {
      action: {
        label: "Undo",
        onClick: () => {
          if (JSON.stringify(latest.current) !== JSON.stringify(after)) return void toast.error("Can't undo: the table changed since", { id: "decision-table-undo-stale" });
          bump();
          onChange(table);
        },
      },
    });
    toasts.current.add(id);
  };
  const hasDefault = Array.isArray(table.default) && table.default.length > 0;
  const nIn = table.inputs.length;
  const nOut = table.outputs.length;
  const disabled = !editable;

  const setInput = (i: number, patch: Partial<DecisionTableBody["inputs"][number]>) => set({ inputs: table.inputs.map((c, k) => (k === i ? { ...c, ...patch } : c)) });
  const setOutput = (o: number, patch: Partial<DecisionTableBody["outputs"][number]>) => set({ outputs: table.outputs.map((c, k) => (k === o ? { ...c, ...patch } : c)) });
  const addInput = () => {
    const name = unique("input", table.inputs.map((c) => c.name));
    set({ inputs: [...table.inputs, { name, expr: { var: name } }], rows: table.rows.map((r) => ({ ...r, tests: [...r.tests, null] })) });
  };
  const removeInput = (i: number) => removal(`input ${table.inputs[i].name}`, { inputs: table.inputs.filter((_, k) => k !== i), rows: table.rows.map((r) => ({ ...r, tests: r.tests.filter((_, k) => k !== i) })) });
  const addOutput = () => {
    const name = unique("output", table.outputs.map((c) => c.name));
    set({
      outputs: [...table.outputs, { name, type: "text" }],
      rows: table.rows.map((r) => ({ ...r, outputs: [...r.outputs, ""] })),
      default: hasDefault ? [...(table.default as unknown[]), ""] : table.default,
    });
  };
  const removeOutput = (o: number) =>
    removal(`output ${table.outputs[o].name}`, {
      outputs: table.outputs.filter((_, k) => k !== o),
      rows: table.rows.map((r) => ({ ...r, outputs: r.outputs.filter((_, k) => k !== o) })),
      default: hasDefault ? (table.default as unknown[]).filter((_, k) => k !== o) : table.default,
    });
  const blankOutputs = () => table.outputs.map((c) => blank(c.type));
  const addRow = () => set({ rows: [...table.rows, { tests: table.inputs.map(() => null), outputs: blankOutputs() }] });
  const removeRow = (r: number) => removal(`row ${r + 1}`, { rows: table.rows.filter((_, k) => k !== r) });
  // Order matters under "First match": a move swaps two rows (only those two rows remount).
  const moveRow = (r: number, d: -1 | 1) => {
    const to = r + d;
    if (!editable || to < 0 || to >= table.rows.length) return;
    const rows = [...table.rows];
    [rows[r], rows[to]] = [rows[to], rows[r]];
    refocus.current = { row: to, dir: d };
    setMoved((m) => ({ ...m, [r]: (m[r] ?? 0) + 1, [to]: (m[to] ?? 0) + 1 }));
    set({ rows });
  };
  const setTest = (r: number, c: number, test: CellTest | null) => set({ rows: table.rows.map((row, k) => (k === r ? { ...row, tests: padTo<CellTest | null>(row.tests as (CellTest | null)[], nIn, null).map((t, j) => (j === c ? test : t)) } : row)) });
  const setRowOutput = (r: number, o: number, v: unknown) => set({ rows: table.rows.map((row, k) => (k === r ? { ...row, outputs: padTo<unknown>(row.outputs, nOut, null).map((x, j) => (j === o ? v : x)) } : row)) });
  const setDefault = (o: number, v: unknown) => set({ default: padTo<unknown>((table.default ?? []) as unknown[], nOut, null).map((x, j) => (j === o ? v : x)) });

  const gaps = problems.filter((p) => p.path === "/rows");
  const defaultProblems = problems.filter((p) => p.path === "/default");
  const colSpan = nIn + nOut + 2;
  return (
    <div ref={grid} data-testid="rule-table-grid" className="space-y-3">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span id="rule-table-hit-label" className="text-muted-foreground">Hit policy</span>
        <Select value={table.hitPolicy} disabled={disabled} onValueChange={(v) => set({ hitPolicy: v as "first" | "collect" })}>
          <SelectTrigger aria-labelledby="rule-table-hit-label" data-testid="rule-table-hit-policy" className="h-8 w-56">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="first">First match</SelectItem>
            <SelectItem value="collect">Collect all matches</SelectItem>
          </SelectContent>
        </Select>
        {editable && (
          <>
            <Button type="button" size="sm" variant="outline" data-testid="rule-table-add-input" onClick={addInput}><Plus className="mr-1 size-3.5" />Input</Button>
            <Button type="button" size="sm" variant="outline" data-testid="rule-table-add-output" onClick={addOutput}><Plus className="mr-1 size-3.5" />Output</Button>
          </>
        )}
      </div>
      {table.hitPolicy === "first" && <p className="text-xs text-muted-foreground" data-testid="rule-table-order-hint">First match: rows are checked top to bottom, so order matters.</p>}
      <div className="overflow-x-auto rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-8">#</TableHead>
              {table.inputs.map((c, i) => (
                <TableHead key={`i${structure}-${i}`} className="align-top" data-testid={`rule-table-input-${i}`}>
                  <div className="space-y-1 py-1">
                    <div className="flex items-center gap-1">
                      <Input value={c.name} disabled={disabled} aria-label={`Input ${i + 1} name`} className="h-8 min-w-28 text-xs font-medium" onChange={(e) => setInput(i, { name: e.target.value })} />
                      {editable && (
                        <Button type="button" size="icon" variant="ghost" className="size-7 shrink-0" aria-label={`Remove input ${c.name}`} onClick={() => removeInput(i)}><Trash2 className="size-3.5" /></Button>
                      )}
                    </div>
                    <TextCell
                      value={c.expr as unknown}
                      print={(v) => printValue(v, names)}
                      parse={(t) => { const r = parseValue(t, names); return r.ok ? (r.expr === null ? { ok: false, message: "An input needs an expression." } : { ok: true, value: r.expr }) : r; }}
                      onCommit={(expr) => setInput(i, { expr: expr as never })}
                      disabled={disabled}
                      label={`Input ${i + 1} expression`}
                    />
                  </div>
                </TableHead>
              ))}
              {table.outputs.map((c, o) => (
                <TableHead key={`o${structure}-${o}`} className="align-top" data-testid={`rule-table-output-${o}`}>
                  <div className="space-y-1 py-1">
                    <div className="flex items-center gap-1">
                      <Input value={c.name} disabled={disabled} aria-label={`Output ${o + 1} name`} className="h-8 min-w-28 text-xs font-medium" onChange={(e) => setOutput(o, { name: e.target.value })} />
                      {editable && nOut > 1 && (
                        <Button type="button" size="icon" variant="ghost" className="size-7 shrink-0" aria-label={`Remove output ${c.name}`} onClick={() => removeOutput(o)}><Trash2 className="size-3.5" /></Button>
                      )}
                    </div>
                    <Select value={typeof c.type === "string" ? c.type : undefined} disabled={disabled} onValueChange={(v) => setOutput(o, { type: v as Scalar })}>
                      <SelectTrigger aria-label={`Output ${o + 1} type`} className="h-8 w-full text-xs">
                        <SelectValue placeholder="list or record" />
                      </SelectTrigger>
                      <SelectContent>
                        {SCALARS.map((t) => <SelectItem key={t} value={t}>{t}</SelectItem>)}
                      </SelectContent>
                    </Select>
                  </div>
                </TableHead>
              ))}
              <TableHead className="w-24" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {table.rows.length === 0 && (
              <TableRow><TableCell colSpan={colSpan} className="text-sm text-muted-foreground">No rows yet.</TableCell></TableRow>
            )}
            {table.rows.map((row, r) => (
              <React.Fragment key={`${structure}-${r}-${moved[r] ?? 0}`}>
                <TableRow data-testid={`rule-table-row-${r}`}>
                  <TableCell className="align-top text-xs text-muted-foreground">{r + 1}</TableCell>
                  {table.inputs.map((_, c) => (
                    <TableCell key={`t${c}`} className="align-top">
                      <TextCell
                        value={(row.tests[c] ?? null) as CellTest | null}
                        print={(v) => printCell(v, names)}
                        parse={(t) => { const p = parseCell(t, names); return p.ok ? { ok: true, value: p.test } : p; }}
                        onCommit={(test) => setTest(r, c, test)}
                        disabled={disabled}
                        label={`Row ${r + 1}, ${table.inputs[c].name} test`}
                        testId={`rule-table-cell-${r}-${c}`}
                      />
                    </TableCell>
                  ))}
                  {table.outputs.map((_, o) => (
                    <TableCell key={`v${o}`} className="align-top">
                      <TextCell
                        value={row.outputs[o]}
                        print={(v) => printValue(v, names)}
                        parse={(t) => { const p = parseValue(t, names); return p.ok ? { ok: true, value: p.expr } : p; }}
                        onCommit={(v) => setRowOutput(r, o, v)}
                        disabled={disabled}
                        label={`Row ${r + 1}, ${table.outputs[o].name}`}
                        testId={`rule-table-out-${r}-${o}`}
                      />
                    </TableCell>
                  ))}
                  <TableCell className="align-top">
                    {editable && (
                      <div className="flex gap-0.5">
                        <Button type="button" size="icon" variant="ghost" className="size-7" aria-label={`Move row ${r + 1} up`} data-testid={`rule-table-up-${r}`} disabled={r === 0} onClick={() => moveRow(r, -1)}><ArrowUp className="size-3.5" /></Button>
                        <Button type="button" size="icon" variant="ghost" className="size-7" aria-label={`Move row ${r + 1} down`} data-testid={`rule-table-down-${r}`} disabled={r === table.rows.length - 1} onClick={() => moveRow(r, 1)}><ArrowDown className="size-3.5" /></Button>
                        <Button type="button" size="icon" variant="ghost" className="size-7" aria-label={`Remove row ${r + 1}`} data-testid={`rule-table-remove-row-${r}`} onClick={() => removeRow(r)}><Trash2 className="size-3.5" /></Button>
                      </div>
                    )}
                  </TableCell>
                </TableRow>
                <ProblemCells colSpan={colSpan} list={underRow(problems, r)} testId={`rule-table-row-problems-${r}`} />
              </React.Fragment>
            ))}
            <ProblemCells colSpan={colSpan} list={gaps} testId="rule-table-gaps" />
            {hasDefault && (
              <TableRow data-testid="rule-table-default-row" className="bg-muted/30">
                <TableCell className="align-top text-xs text-muted-foreground">else</TableCell>
                <TableCell colSpan={nIn} className="align-top text-xs text-muted-foreground">No row matches</TableCell>
                {table.outputs.map((_, o) => (
                  <TableCell key={`d${structure}-${o}`} className="align-top">
                    <TextCell
                      value={(table.default as unknown[])[o]}
                      print={(v) => printValue(v, names)}
                      parse={(t) => { const p = parseValue(t, names); return p.ok ? { ok: true, value: p.expr } : p; }}
                      onCommit={(v) => setDefault(o, v)}
                      disabled={disabled}
                      label={`Default, ${table.outputs[o].name}`}
                      testId={`rule-table-default-${o}`}
                    />
                  </TableCell>
                ))}
                <TableCell />
              </TableRow>
            )}
            <ProblemCells colSpan={colSpan} list={defaultProblems} testId="rule-table-default-problems" />
          </TableBody>
        </Table>
      </div>
      {editable && (
        <div className="flex gap-2">
          <Button type="button" size="sm" variant="outline" data-testid="rule-table-add-row" onClick={addRow}><Plus className="mr-1 size-3.5" />Row</Button>
          <Button type="button" size="sm" variant="outline" data-testid="rule-table-toggle-default" onClick={() => set({ default: hasDefault ? null : blankOutputs() })}>
            {hasDefault ? "Remove default row" : "Add default row"}
          </Button>
        </div>
      )}
    </div>
  );
}
