"use client";

import type { ColumnOptions, ColumnRules } from "@wb/types";
import { Checkbox } from "@wb/ui/components/checkbox";
import { Input } from "@wb/ui/components/input";
import { Label } from "@wb/ui/components/label";
import { Field } from "@wb/ui/blocks/field";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import type { ColumnSetting } from "./column-settings";

const num = (v: string): number | undefined => (v.trim() === "" ? undefined : Number(v));

/** The rule and option inputs a type asks for (`settings`, from COLUMN_TYPE_SETTINGS), except choices and links. */
export function RulesEditor({
  settings,
  rules,
  options,
  onRules,
  onOptions,
  errors,
}: {
  settings: ColumnSetting[];
  rules: ColumnRules;
  options: ColumnOptions;
  onRules: (r: ColumnRules) => void;
  onOptions: (o: ColumnOptions) => void;
  errors: Record<string, string>;
}) {
  const has = (s: ColumnSetting) => settings.includes(s);
  const numberField = (key: "minLength" | "maxLength" | "min" | "max" | "precision", label: string) => (
    <Field label={label} htmlFor={`rule-${key}`} error={errors[key]}>
      <Input
        id={`rule-${key}`}
        type="number"
        value={rules[key] ?? ""}
        onChange={(e) => onRules({ ...rules, [key]: num(e.target.value) })}
      />
    </Field>
  );
  return (
    <div className="space-y-3">
      {has("currency") && (
        <Field label="Currency" htmlFor="opt-currency" help="An ISO code such as INR or USD." error={errors.currency}>
          <Input id="opt-currency" value={options.currency ?? ""} onChange={(e) => onOptions({ ...options, currency: e.target.value })} />
        </Field>
      )}
      {has("validator") && (
        <Field label="Check the value as" htmlFor="opt-validator" help="The value is stored sealed and shown masked; this only checks it when it is typed." error={errors.validator}>
          <Select value={options.validator ?? "none"} onValueChange={(v) => onOptions({ ...options, validator: v as "none" | "aadhaar" })}>
            <SelectTrigger id="opt-validator" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="none">Any text</SelectItem>
              <SelectItem value="aadhaar">Aadhaar number (12 digits, checksum)</SelectItem>
            </SelectContent>
          </Select>
        </Field>
      )}
      {(has("minLength") || has("maxLength")) && (
        <div className="grid grid-cols-2 gap-3">
          {has("minLength") && numberField("minLength", "Minimum length")}
          {has("maxLength") && numberField("maxLength", "Maximum length")}
        </div>
      )}
      {has("pattern") && (
        <>
          <Field label="Pattern" htmlFor="rule-pattern" help="A regular expression the value must match." error={errors.pattern}>
            <Input id="rule-pattern" className="font-mono" value={rules.pattern ?? ""} onChange={(e) => onRules({ ...rules, pattern: e.target.value || undefined })} />
          </Field>
          {rules.pattern && (
            <Field label="Pattern message" htmlFor="rule-pattern-message">
              <Input
                id="rule-pattern-message"
                value={rules.patternMessage ?? ""}
                onChange={(e) => onRules({ ...rules, patternMessage: e.target.value || undefined })}
              />
            </Field>
          )}
        </>
      )}
      {(has("min") || has("max")) && (
        <div className="grid grid-cols-2 gap-3">
          {has("min") && numberField("min", "Minimum")}
          {has("max") && numberField("max", "Maximum")}
        </div>
      )}
      {has("precision") && numberField("precision", "Decimal places")}
      {has("integer") && (
        <div className="flex items-center gap-2">
          <Checkbox id="rule-integer" checked={!!rules.integer} onCheckedChange={(c) => onRules({ ...rules, integer: c === true || undefined })} />
          <Label htmlFor="rule-integer" className="text-sm">
            Whole numbers only
          </Label>
        </div>
      )}
    </div>
  );
}
