"use client";

import type { ColumnOptions, ColumnType } from "@wb/types";
import { Checkbox } from "@wb/ui/components/checkbox";
import { Input } from "@wb/ui/components/input";
import { Label } from "@wb/ui/components/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { Field } from "@wb/ui/blocks/field";
import { isoToLocal, localToIso } from "./column-settings";

const NONE = "__none__";

/**
 * The default-value input for `type`. Values stay as typed (strings, or a boolean / string list); `validateCell`
 * in `addColumnRequestFrom` coerces and checks them against the column.
 */
export function DefaultValue({
  type,
  options,
  value,
  onChange,
  error,
}: {
  type: ColumnType;
  options: ColumnOptions;
  value: unknown;
  onChange: (v: unknown) => void;
  error?: string;
}) {
  const choices = options.choices ?? [];
  let control: React.ReactNode;
  if (type === "checkbox") {
    control = (
      <div className="flex items-center gap-2">
        <Checkbox id="default-value" checked={value === true} onCheckedChange={(c) => onChange(c === true ? true : undefined)} />
        <Label htmlFor="default-value" className="text-sm">
          Checked
        </Label>
      </div>
    );
  } else if (type === "single_select") {
    control = (
      <Select value={typeof value === "string" ? value : NONE} onValueChange={(v) => onChange(v === NONE ? undefined : v)}>
        <SelectTrigger id="default-value" className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={NONE}>No default</SelectItem>
          {choices.filter((c) => c.value).map((c) => (
            <SelectItem key={c.value} value={c.value}>
              {c.label || c.value}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    );
  } else if (type === "multi_select") {
    const chosen = Array.isArray(value) ? (value as string[]) : [];
    control = (
      <div className="space-y-1">
        {choices.filter((c) => c.value).map((c) => (
          <div key={c.value} className="flex items-center gap-2">
            <Checkbox
              id={`default-${c.value}`}
              checked={chosen.includes(c.value)}
              onCheckedChange={(on) => onChange(on === true ? [...chosen, c.value] : chosen.filter((v) => v !== c.value))}
            />
            <Label htmlFor={`default-${c.value}`} className="text-sm">
              {c.label || c.value}
            </Label>
          </div>
        ))}
      </div>
    );
  } else {
    const inputType = type === "date" ? "date" : type === "datetime" ? "datetime-local" : type === "number" || type === "currency" ? "number" : "text";
    control = (
      <Input
        id="default-value"
        type={inputType}
        value={typeof value === "string" ? (type === "datetime" ? isoToLocal(value) : value) : ""}
        // A datetime-local value has no zone; store it as the UTC instant it means for this builder.
        onChange={(e) => onChange(type === "datetime" ? localToIso(e.target.value) : e.target.value)}
      />
    );
  }
  return (
    <Field label="Default value" htmlFor="default-value" error={error}>
      {control}
    </Field>
  );
}
