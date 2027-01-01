"use client";

import * as React from "react";
import { PlusIcon, Trash2Icon } from "lucide-react";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { recordFromRows, rowsOfRecord, type KvRow, type RecordOpts } from "./template-rows";
import { TokenPicker } from "./transition-inspector/token-picker";

type Row = KvRow & { uid: number };
/** Unfinished (invalid) rows by `heldKey`, kept above unmounts: an editor that remounts shows them again. Released once valid. */
const heldRows = new Map<string, Row[]>();
let nextUid = 1;
const withUid = (r: KvRow): Row => ({ ...r, uid: nextUid++ });

export type NameChoice = { key: string; label: string };

/**
 * Edits a `name → value` map as rows (see `template-rows.ts`). Only a complete, consistent map is passed to `onChange`;
 * a row with a problem shows it and holds the change back (`onValidity(false)` lets the parent say "Not saved"), and a
 * row with nothing filled in yet is ignored. The rows are seeded from `value` when the editor mounts: the parent
 * remounts it (change its `key`) to show a different server value. `errors` are server messages per name.
 * With `names` the name is picked from a list (columns) and literals are read by the column type in `opts.types`.
 */
export function TemplateRowsEditor({
  value,
  onChange,
  onValidity,
  disabled,
  label,
  tokens = [],
  names,
  namePlaceholder = "name",
  valuePlaceholder = "value or {{payload.field}}",
  opts,
  errors = {},
  addLabel = "Add row",
  heldKey,
}: {
  value: Record<string, unknown>;
  onChange: (value: Record<string, unknown>) => void;
  onValidity?: (valid: boolean) => void;
  disabled?: boolean;
  /** Accessible-name prefix of the row controls. */
  label: string;
  tokens?: string[];
  names?: NameChoice[];
  namePlaceholder?: string;
  valuePlaceholder?: string;
  opts?: RecordOpts;
  errors?: Record<string, string[]>;
  addLabel?: string;
  /** Unique per editor: unfinished rows are kept under it while they are invalid (and shown again after a remount). */
  heldKey?: string;
}) {
  const [rows, setRows] = React.useState<Row[]>(() => (heldKey ? heldRows.get(heldKey) : undefined) ?? rowsOfRecord(value).map(withUid));
  const [orig] = React.useState(value);
  // Tell the parent what state the rows are in when they appear (a held unfinished row is not saved) and that they are gone
  // when they disappear (a card that switched kind or mode no longer has them, so they must not block its save).
  const validity = React.useRef(onValidity);
  React.useEffect(() => {
    validity.current = onValidity;
  });
  React.useEffect(() => {
    const report = validity.current;
    report?.(Object.keys(recordFromRows(orig, rows, opts).errors).length === 0);
    return () => report?.(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const edit = (next: Row[]) => {
    setRows(next);
    const built = recordFromRows(orig, next, opts);
    const valid = Object.keys(built.errors).length === 0;
    if (heldKey) {
      if (valid) heldRows.delete(heldKey);
      else heldRows.set(heldKey, next);
    }
    onValidity?.(valid);
    if (valid) onChange(built.value);
  };
  const patch = (uid: number, p: Partial<KvRow>) => edit(rows.map((r) => (r.uid === uid ? { ...r, ...p } : r)));
  const built = recordFromRows(orig, rows, opts);

  return (
    <div className="space-y-2" data-testid="template-rows">
      {rows.map((r, n) => {
        const server = errors[r.key.trim()] ?? [];
        const choices = names ? [...names, ...(r.key !== "" && !names.some((c) => c.key === r.key) ? [{ key: r.key, label: `${r.key} (missing)` }] : [])] : [];
        return (
          <div key={r.uid} data-testid="template-row" className="space-y-1">
            <div className="flex flex-wrap items-center gap-1.5">
              {names ? (
                <Select value={r.key} disabled={disabled} onValueChange={(v) => patch(r.uid, { key: v })}>
                  <SelectTrigger size="sm" className="w-40" aria-label={`${label} name ${n + 1}`}>
                    <SelectValue placeholder={namePlaceholder} />
                  </SelectTrigger>
                  <SelectContent>
                    {choices.map((c) => (
                      <SelectItem key={c.key} value={c.key}>
                        {c.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : (
                <Input aria-label={`${label} name ${n + 1}`} className="h-8 w-32 font-mono text-xs" placeholder={namePlaceholder} disabled={disabled} value={r.key} onChange={(e) => patch(r.uid, { key: e.target.value })} />
              )}
              <span className="text-xs text-muted-foreground">=</span>
              <Input aria-label={`${label} value ${n + 1}`} className="h-8 min-w-32 flex-1 font-mono text-xs" placeholder={valuePlaceholder} disabled={disabled} value={r.text} onChange={(e) => patch(r.uid, { text: e.target.value })} />
              {tokens.length > 0 && <TokenPicker label={`Insert token into ${label} value ${n + 1}`} tokens={tokens} disabled={disabled} onPick={(t) => patch(r.uid, { text: `${r.text}${t}` })} />}
              <Button type="button" size="icon-xs" variant="ghost" aria-label={`Remove ${label} row ${n + 1}`} disabled={disabled} onClick={() => edit(rows.filter((x) => x.uid !== r.uid))}>
                <Trash2Icon />
              </Button>
            </div>
            {built.errors[n] && <p className="text-xs text-destructive">{built.errors[n]}</p>}
            {server.map((m) => (
              <p key={m} data-testid="mapping-issue" role="alert" className="text-xs text-destructive">
                {m}
              </p>
            ))}
          </div>
        );
      })}
      <Button type="button" size="xs" variant="outline" disabled={disabled} onClick={() => setRows([...rows, withUid({ key: "", text: "" })])}>
        <PlusIcon />
        {addLabel}
      </Button>
    </div>
  );
}
