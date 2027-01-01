"use client";

import * as React from "react";
import { AlertCircleIcon, CheckIcon, RotateCwIcon, XIcon } from "lucide-react";
import { Badge } from "@wb/ui/components/badge";
import { Checkbox } from "@wb/ui/components/checkbox";
import { Label } from "@wb/ui/components/label";
import { RadioGroup, RadioGroupItem } from "@wb/ui/components/radio-group";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { cn } from "@wb/ui/lib/utils";
import { fieldOptions, pickableOptions } from "../../logic/evaluate";
import { fieldRules, type FieldOption } from "../../logic/types";
import { controlA11y, dash, optionLabel, readCls, sameOption } from "./shared";
import { Combobox } from "@wb/ui/blocks/combobox";
import { useSourcedOptions } from "./use-sourced-options";
import type { FieldWidgetProps } from "../types";

/** select, multiselect, checkbox */
export function ChoiceField(props: FieldWidgetProps) {
  if (props.field.type === "checkbox") return <CheckboxField {...props} />;
  if (fieldRules(props.field).options_source) return <SourcedChoiceField {...props} />;
  if (props.field.type === "multiselect") return <MultiSelectField {...props} />;
  return <SelectField {...props} />;
}

/** Static options, or the options_by list for the parent's current value. */
function useOptions({ field, scope, value }: FieldWidgetProps): FieldOption[] {
  const rules = field.rules;
  return React.useMemo(() => pickableOptions(fieldOptions(fieldRules({ rules }), scope), value), [rules, scope, value]);
}

function parentHint(props: FieldWidgetProps): string | undefined {
  const ob = fieldRules(props.field).options_by;
  if (!ob) return undefined;
  return `Pick ${ob.field.replace(/_/g, " ")} first`;
}

// ---- chips / radio ------------------------------------------------------------------------------------------

function Chips({
  options,
  isSelected,
  onToggle,
  disabled,
  invalid,
  id,
  labelledBy,
  describedBy,
}: {
  options: FieldOption[];
  isSelected: (v: unknown) => boolean;
  onToggle: (v: unknown) => void;
  disabled?: boolean;
  invalid?: boolean;
  id: string;
  labelledBy?: string;
  describedBy?: string;
}) {
  return (
    <div id={id} role="group" aria-labelledby={labelledBy} aria-describedby={describedBy} className="flex min-h-8 flex-wrap items-center gap-1.5" aria-invalid={invalid}>
      {options.map((o, i) => {
        const on = isSelected(o.value);
        return (
          <button
            key={i}
            type="button"
            role="checkbox"
            aria-checked={on}
            disabled={disabled}
            onClick={() => onToggle(o.value)}
            className={cn(
              "inline-flex h-7 items-center gap-1 rounded-full border px-3 text-sm transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
              on ? "border-primary bg-primary text-primary-foreground" : "bg-background hover:bg-accent",
              invalid && !on && "border-destructive/60",
            )}
          >
            {on && <CheckIcon className="size-3.5" />}
            {o.label ?? String(o.value)}
          </button>
        );
      })}
    </div>
  );
}

function Radios({
  options,
  value,
  onChange,
  disabled,
  invalid,
  id,
  labelledBy,
  describedBy,
}: {
  options: FieldOption[];
  value: unknown;
  onChange: (v: unknown) => void;
  disabled?: boolean;
  invalid?: boolean;
  id: string;
  labelledBy?: string;
  describedBy?: string;
}) {
  const index = options.findIndex((o) => sameOption(o.value, value));
  return (
    <RadioGroup
      id={id}
      value={index >= 0 ? String(index) : ""}
      onValueChange={(v) => onChange(options[Number(v)]?.value ?? null)}
      disabled={disabled}
      aria-invalid={invalid}
      aria-labelledby={labelledBy}
      aria-describedby={describedBy}
      className="flex min-h-8 flex-wrap items-center gap-x-4 gap-y-1.5"
    >
      {options.map((o, i) => (
        <label key={i} className="flex cursor-pointer items-center gap-1.5 text-sm">
          <RadioGroupItem value={String(i)} aria-invalid={invalid} />
          {o.label ?? String(o.value)}
        </label>
      ))}
    </RadioGroup>
  );
}

function NoOptions({ text }: { text: string }) {
  return <p className="flex h-8 items-center rounded-md border border-dashed px-2.5 text-sm text-muted-foreground">{text}</p>;
}

// ---- select -------------------------------------------------------------------------------------------------

function SelectField(props: FieldWidgetProps) {
  const { field, value, onChange, error, required, mode, id, labelledBy, describedBy } = props;
  const options = useOptions(props);
  const empty = value === null || value === undefined || value === "";
  if (mode === "read") return <p className={readCls}>{empty ? dash(null) : optionLabel(options, value)}</p>;
  if (fieldRules(field).options_by && options.length === 0) return <NoOptions text={parentHint(props) ?? "No options"} />;

  const display = fieldRules(field).display ?? "dropdown";
  if (display === "chips") {
    return (
      <Chips
        id={id}
        options={options}
        invalid={!!error}
        labelledBy={labelledBy}
        describedBy={describedBy}
        disabled={field.read_only}
        isSelected={(v) => !empty && sameOption(v, value)}
        onToggle={(v) => onChange(!empty && sameOption(v, value) && !required ? null : v)}
      />
    );
  }
  if (display === "radio") {
    return <Radios id={id} options={options} value={value} onChange={onChange} disabled={field.read_only} invalid={!!error} labelledBy={labelledBy} describedBy={describedBy} />;
  }

  // Radix Select values are strings: use the option index, map back to the typed option value.
  const index = empty ? -1 : options.findIndex((o) => sameOption(o.value, value));
  return (
    <div className="relative">
      <Select value={index >= 0 ? String(index) : ""} disabled={field.read_only} onValueChange={(v) => onChange(options[Number(v)]?.value ?? null)}>
        <SelectTrigger id={id} className={cn("w-full", !empty && !required && !field.read_only && "pr-14")} {...controlA11y({ error, required, describedBy })}>
          <SelectValue placeholder={field.placeholder ?? "Select…"}>
            {index >= 0 ? optionLabel(options, value) : !empty ? String(value) : undefined}
          </SelectValue>
        </SelectTrigger>
        <SelectContent>
          {options.map((o, i) => (
            <SelectItem key={i} value={String(i)}>
              {o.label ?? String(o.value)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {!empty && !required && !field.read_only && (
        <button
          type="button"
          aria-label="Clear"
          onClick={() => onChange(null)}
          className="absolute top-1/2 right-8 flex size-6 -translate-y-1/2 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent"
        >
          <XIcon className="size-3.5" />
        </button>
      )}
    </div>
  );
}

function MultiSelectField(props: FieldWidgetProps) {
  const { field, value, onChange, error, required, mode, id, labelledBy, describedBy } = props;
  const options = useOptions(props);
  const arr = Array.isArray(value) ? (value as unknown[]) : [];
  if (mode === "read") {
    return (
      <div className="flex min-h-8 flex-wrap items-center gap-1 py-1">
        {arr.length === 0 ? (
          <span className="text-sm">{dash(null)}</span>
        ) : (
          arr.map((v, i) => (
            <Badge key={i} variant="secondary" className="font-normal">
              {optionLabel(options, v)}
            </Badge>
          ))
        )}
      </div>
    );
  }
  if (fieldRules(field).options_by && options.length === 0) return <NoOptions text={parentHint(props) ?? "No options"} />;
  const toggle = (v: unknown) => {
    const has = arr.some((x) => sameOption(x, v));
    onChange(has ? arr.filter((x) => !sameOption(x, v)) : [...arr, v]);
  };
  if (fieldRules(field).display === "chips" || fieldRules(field).display === "radio") {
    return (
      <Chips
        id={id}
        options={options}
        invalid={!!error}
        labelledBy={labelledBy}
        describedBy={describedBy}
        disabled={field.read_only}
        isSelected={(v) => arr.some((x) => sameOption(x, v))}
        onToggle={toggle}
      />
    );
  }
  const selectedKeys = options
    .map((o, i) => (arr.some((v) => sameOption(v, o.value)) ? String(i) : null))
    .filter((k): k is string => k !== null);
  return (
    <Combobox
      id={id}
      multiple
      invalid={!!error}
      aria-describedby={describedBy}
      aria-required={required || undefined}
      disabled={field.read_only}
      placeholder={field.placeholder ?? "Select…"}
      options={options.map((o, i) => ({ key: String(i), label: o.label ?? String(o.value) }))}
      selected={selectedKeys}
      onClear={() => onChange([])}
      onToggle={(key) => {
        const opt = options[Number(key)];
        if (opt) toggle(opt.value);
      }}
      renderValue={() =>
        arr.map((v, i) => (
          <Badge key={i} variant="secondary" className="font-normal">
            {optionLabel(options, v)}
          </Badge>
        ))
      }
    />
  );
}

// ---- options_source -----------------------------------------------------------------------------------------

/** Labels of values picked from API-sourced lists, so a value keeps its label after the list changes. */
const pickedLabels = new Map<string, string>();

function SourcedChoiceField(props: FieldWidgetProps) {
  const { field, value, onChange, error, required, mode, id, scope, labelledBy, describedBy } = props;
  const src = fieldRules(field).options_source!;
  const multiple = field.type === "multiselect";
  const values: unknown[] = multiple ? (Array.isArray(value) ? value : []) : value === null || value === undefined || value === "" ? [] : [value];
  const [open, setOpen] = React.useState(false);
  const [search, setSearch] = React.useState("");
  const labelKey = (v: unknown) => `${src.operation}:${String(v)}`;
  const missingLabel = values.some((v) => !pickedLabels.has(labelKey(v)));
  const { options, loading, error: loadError, refetch } = useSourcedOptions(src, scope, {
    enabled: open || missingLabel,
    search: src.search_input ? search : "",
  });
  for (const o of options) if (!pickedLabels.has(labelKey(o.value))) pickedLabels.set(labelKey(o.value), o.label);
  const labelOf = (v: unknown) => pickedLabels.get(labelKey(v)) ?? String(v);

  if (mode === "read") {
    if (values.length === 0) return <p className={readCls}>{dash(null)}</p>;
    return <p className={readCls}>{values.map(labelOf).join(", ")}</p>;
  }

  const keyed = options.map((o) => ({ key: String(o.value), label: o.label }));
  // Keep selected values listed even when the current search doesn't return them.
  for (const v of values) if (!keyed.some((k) => k.key === String(v))) keyed.unshift({ key: String(v), label: labelOf(v) });

  return (
    <div className="space-y-1">
      <Combobox
        id={id}
        multiple={multiple}
        invalid={!!error}
        aria-describedby={describedBy}
        aria-required={required || undefined}
        disabled={field.read_only}
        placeholder={field.placeholder ?? (src.search_input ? "Search…" : "Select…")}
        searchPlaceholder={src.search_input ? "Type to search…" : "Filter…"}
        emptyText={loadError ? "Couldn't load options" : loading ? "Loading…" : "No matches"}
        loading={loading && options.length === 0}
        onSearch={src.search_input ? setSearch : undefined}
        onOpenChange={setOpen}
        options={keyed}
        selected={values.map((v) => String(v))}
        onClear={() => onChange(multiple ? [] : null)}
        onToggle={(key) => {
          const opt = options.find((o) => String(o.value) === key);
          const v = opt ? opt.value : values.find((x) => String(x) === key);
          if (v === undefined) return;
          if (opt) pickedLabels.set(labelKey(opt.value), opt.label);
          if (!multiple) return onChange(values.length && String(values[0]) === key ? null : v);
          onChange(values.some((x) => String(x) === key) ? values.filter((x) => String(x) !== key) : [...values, v]);
        }}
        renderValue={
          multiple
            ? () =>
                values.map((v, i) => (
                  <Badge key={i} variant="secondary" className="font-normal">
                    {labelOf(v)}
                  </Badge>
                ))
            : undefined
        }
      />
      {loadError && open && (
        <p className="flex items-center gap-1 text-xs text-destructive">
          <AlertCircleIcon className="size-3" /> {loadError}
          <button type="button" className="ml-1 inline-flex min-h-6 items-center gap-0.5 underline" onClick={refetch}>
            <RotateCwIcon className="size-3" /> Retry
          </button>
        </p>
      )}
    </div>
  );
}

function CheckboxField({ field, value, onChange, error, mode, required, describedBy, id }: FieldWidgetProps) {
  const checked = typeof value === "boolean" ? value : Boolean(value);
  if (mode === "read") return <p className={readCls}>{checked ? "Yes" : "No"}</p>;
  return (
    <div className="flex min-h-8 items-center gap-2">
      <Checkbox id={id} checked={checked} disabled={field.read_only} {...controlA11y({ error, required, describedBy })} onCheckedChange={(v) => onChange(v === true)} />
      {field.placeholder && (
        <Label htmlFor={id} className="text-sm font-normal">
          {field.placeholder}
        </Label>
      )}
    </div>
  );
}
