"use client";

import type { RowTarget } from "@wb/types";
import { Input } from "@wb/ui/components/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import * as React from "react";
import { type EffectKind, parseLiteral, targetChoices } from "./effects-form";
import { textOfInput } from "./pipeline-forms";
import { TokenPicker } from "./transition-inspector/token-picker";

type TableLike = Parameters<typeof targetChoices>[0]["effectTable"];

const encode = (t: RowTarget | undefined): string => (!t ? "" : "linkColumn" in t ? `link:${t.linkColumn}` : "effect" in t ? `effect:${t.effect}` : "id" in t ? "id" : `lookup:${t.lookup.column}`);

/**
 * Picks the row an update or fire effect acts on: "Linked row via <link column>" (a link column of this transition's
 * row to `table`), "Row created by effect <key>" (an earlier create_row effect of the same table) or
 * "Find by <unique column> = <template>". `table` is the effect's table; `thisTable` the transition's own.
 */
export function RowTargetPicker({
  table,
  thisTable,
  prior,
  value,
  onChange,
  tokens,
  disabled,
  label = "Effect target",
}: {
  table: TableLike;
  thisTable: TableLike;
  /** The effects before this one. */
  prior: { key: string; kind: EffectKind; table: string }[];
  value: RowTarget | undefined;
  onChange: (value: RowTarget | undefined) => void;
  /** Template tokens for the lookup value. */
  tokens: string[];
  disabled?: boolean;
  /** Accessible name of the select; the lookup value input is "<label> lookup value". */
  label?: string;
}) {
  const choices = targetChoices({ thisTable, effectTable: table, prior });
  const current = encode(value);
  const known = ["id", ...choices.links.map((c) => `link:${c.column}`), ...choices.effects.map((c) => `effect:${c.key}`), ...choices.uniques.map((c) => `lookup:${c.column}`)];

  function pick(v: string) {
    if (v === "id") return onChange({ id: value && "id" in value ? value.id : "" });
    const at = v.indexOf(":");
    const kind = v.slice(0, at);
    const rest = v.slice(at + 1);
    if (kind === "link") onChange({ linkColumn: rest });
    else if (kind === "effect") onChange({ effect: rest });
    else onChange({ lookup: { column: rest, value: value && "lookup" in value && value.lookup.column === rest ? value.lookup.value : "" } });
  }

  const lookup = value && "lookup" in value ? value.lookup : null;
  return (
    <div className="space-y-1.5">
      <Select value={current} disabled={disabled || !table} onValueChange={pick}>
        <SelectTrigger className="w-full" aria-label={label}>
          <SelectValue placeholder={table ? "Choose the row" : "Pick a table first"} />
        </SelectTrigger>
        <SelectContent>
          {choices.links.map((c) => (
            <SelectItem key={`l:${c.column}`} value={`link:${c.column}`}>
              Linked row via {c.label}
            </SelectItem>
          ))}
          {choices.effects.map((c) => (
            <SelectItem key={`e:${c.key}`} value={`effect:${c.key}`}>
              Row created by effect {c.key}
            </SelectItem>
          ))}
          {choices.uniques.map((c) => (
            <SelectItem key={`u:${c.column}`} value={`lookup:${c.column}`}>
              Find by {c.label} = …
            </SelectItem>
          ))}
          <SelectItem value="id">Row with this id = …</SelectItem>
          {current !== "" && !known.includes(current) && <SelectItem value={current}>{current.replace(":", " ")} (not available)</SelectItem>}
        </SelectContent>
      </Select>
      {value && "id" in value && (
        <div className="flex items-center gap-1.5">
          <span className="shrink-0 font-mono text-xs">id =</span>
          <IdValue label={label} value={textOfInput(value.id)} tokens={tokens} disabled={disabled} onChange={(id) => onChange({ id })} />
        </div>
      )}
      {lookup && (
        <LookupValue
          key={lookup.column}
          label={label}
          column={lookup.column}
          type={table?.columns.find((c) => c.key === lookup.column)?.type}
          value={lookup.value}
          tokens={tokens}
          disabled={disabled}
          onChange={(v) => onChange({ lookup: { column: lookup.column, value: v } })}
        />
      )}
    </div>
  );
}

/**
 * The lookup value. The text is kept here (typing "5." must not be rewritten to 5) and the value passed up is the text
 * read by the column's type (a number column looks up 5, not "5"); text that does not fit stays as typed.
 */
function LookupValue({ label, column, type, value, tokens, disabled, onChange }: { label: string; column: string; type: string | undefined; value: unknown; tokens: string[]; disabled?: boolean; onChange: (v: unknown) => void }) {
  const [text, setText] = React.useState(() => textOfInput(value));
  const set = (t: string) => {
    setText(t);
    const p = parseLiteral(t, type);
    onChange(p.ok ? p.value : t);
  };
  return (
    <div className="flex items-center gap-1.5">
      <span className="shrink-0 font-mono text-xs">{column} =</span>
      <Input aria-label={`${label} lookup value`} className="h-8 flex-1 font-mono text-xs" placeholder="value or {{row.field}}" disabled={disabled} value={text} onChange={(ev) => set(ev.target.value)} />
      <TokenPicker label={`Insert token into ${label} lookup value`} tokens={tokens} disabled={disabled} onPick={(t) => set(`${text}${t}`)} />
    </div>
  );
}

/** The id template of an `{id}` target: text or a `{{token}}` such as `{{item.id}}`. */
function IdValue({ label, value, tokens, disabled, onChange }: { label: string; value: string; tokens: string[]; disabled?: boolean; onChange: (v: string) => void }) {
  return (
    <>
      <Input aria-label={`${label} row id`} className="h-8 flex-1 font-mono text-xs" placeholder="{{row.field}}" disabled={disabled} value={value} onChange={(ev) => onChange(ev.target.value)} />
      <TokenPicker label={`Insert token into ${label} row id`} tokens={tokens} disabled={disabled} onPick={(t) => onChange(`${value}${t}`)} />
    </>
  );
}
