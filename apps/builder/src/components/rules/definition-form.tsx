"use client";

import * as React from "react";
import { PlusIcon, Trash2Icon } from "lucide-react";
import type { RuleDTO, RuleInputDecl, RuleParamDecl, RuleType } from "@wb/types";
import { CommitInput } from "@wb/ui/blocks/commit-input";
import { Field } from "@wb/ui/blocks/field";
import { Badge } from "@wb/ui/components/badge";
import { Button } from "@wb/ui/components/button";
import { Checkbox } from "@wb/ui/components/checkbox";
import { Input } from "@wb/ui/components/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@wb/ui/components/table";
import { parseDefault, renameKey, valueText, type DraftFields } from "./draft-state";
import { kindLabel } from "./rules-list-model";
import { sectionTitleClass } from "@wb/ui/lib/typography";

const SCALARS = ["number", "currency", "text", "boolean", "date", "datetime"] as const;
type Scalar = (typeof SCALARS)[number];

/** `number`, or `list of number`, `record`. */
export function typeLabel(t: RuleType): string {
  if (typeof t === "string") return t;
  if (typeof t !== "object" || t === null) return "unknown";
  return "list" in t ? `list of ${typeLabel(t.list)}` : "record";
}

function TypeSelect({ value, onChange, disabled, label }: { value: RuleType; onChange: (t: Scalar) => void; disabled: boolean; label: string }) {
  if (typeof value !== "string") {
    return (
      <Badge variant="secondary" className="rounded-sm px-1.5 font-normal" title="Edit this type on the JSON tab">
        {typeLabel(value)}
      </Badge>
    );
  }
  return (
    <Select value={value} disabled={disabled} onValueChange={(v) => onChange(v as Scalar)}>
      <SelectTrigger aria-label={label} className="h-8 w-32">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {SCALARS.map((t) => (
          <SelectItem key={t} value={t}>
            {t}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

const freeName = (taken: Record<string, unknown>, stem: string) => {
  let n = 1;
  while (Object.hasOwn(taken, `${stem}_${n}`)) n++;
  return `${stem}_${n}`;
};

/**
 * Key (read-only), name, kind (read-only), description, inputs (type, required, default), params and the output type.
 * Types that are lists or records show as labels and are edited on the JSON tab.
 */
export function DefinitionForm({ rule, fields, editable, onChange }: { rule: RuleDTO; fields: DraftFields; editable: boolean; onChange: (patch: Partial<DraftFields>) => void }) {
  const [errors, setErrors] = React.useState<Record<string, string>>({});
  const setError = (k: string, msg: string | null) =>
    setErrors((e) => {
      if (msg === null) {
        if (!(k in e)) return e;
        return Object.fromEntries(Object.entries(e).filter(([n]) => n !== k));
      }
      return { ...e, [k]: msg };
    });

  const setInput = (name: string, decl: RuleInputDecl) => onChange({ inputs: { ...fields.inputs, [name]: decl } });
  const setParam = (name: string, decl: RuleParamDecl) => onChange({ params: { ...fields.params, [name]: decl } });
  const withoutKey = <T,>(m: Record<string, T>, k: string) => Object.fromEntries(Object.entries(m).filter(([n]) => n !== k));

  const rename = <T,>(kind: "inputs" | "params", map: Record<string, T>, from: string, to: string) => {
    const t = to.trim();
    const next = renameKey(map, from, t);
    if (next === null) return setError(`${kind}:${from}`, t === "" ? "Name is required" : `"${t}" is already used`);
    setError(`${kind}:${from}`, null);
    if (next !== map) onChange({ [kind]: next } as Partial<DraftFields>);
  };

  return (
    <div data-testid="rule-form" className="space-y-4">
      <div className="grid gap-3 md:grid-cols-3">
        <Field label="Key" htmlFor="rule-key">
          <Input id="rule-key" data-testid="rule-key" readOnly value={rule.key} className="font-mono" />
        </Field>
        <Field label="Name" htmlFor="rule-name">
          <CommitInput id="rule-name" data-testid="rule-name" disabled={!editable} value={fields.name} onCommit={(t) => t.trim() && onChange({ name: t.trim() })} />
        </Field>
        <Field label="Kind" htmlFor="rule-kind">
          <Input id="rule-kind" data-testid="rule-kind" readOnly value={kindLabel(rule.kind)} />
        </Field>
      </div>
      <Field label="Description" htmlFor="rule-description">
        <CommitInput id="rule-description" data-testid="rule-description" disabled={!editable} value={fields.description ?? ""} onCommit={(t) => onChange({ description: t.trim() === "" ? null : t })} />
      </Field>

      <section className="space-y-2" aria-label="Inputs">
        <div className="flex items-center justify-between">
          <h2 className={sectionTitleClass}>Inputs</h2>
          {editable && (
            <Button size="sm" variant="outline" data-testid="rule-input-add" onClick={() => setInput(freeName(fields.inputs, "input"), { type: "number", required: true })}>
              <PlusIcon />
              Add input
            </Button>
          )}
        </div>
        {Object.keys(fields.inputs).length === 0 ? (
          <p className="text-xs text-muted-foreground">No inputs. The date the rule is as of (as_of) is always available.</p>
        ) : (
          <div className="overflow-hidden rounded-md border">
            <Table data-testid="rule-inputs">
              <TableHeader>
                <TableRow>
                  <TableHead>Name</TableHead>
                  <TableHead>Type</TableHead>
                  <TableHead>Required</TableHead>
                  <TableHead>Default</TableHead>
                  <TableHead className="w-10" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {Object.entries(fields.inputs).map(([name, decl]) => (
                  <TableRow key={name} data-testid="rule-input-row">
                    <TableCell>
                      <CommitInput aria-label={`Input name ${name}`} data-testid="rule-input-name" className="h-8 font-mono" disabled={!editable} value={name} aria-invalid={`inputs:${name}` in errors ? true : undefined} onCommit={(t) => rename("inputs", fields.inputs, name, t)} />
                      {errors[`inputs:${name}`] && <p className="mt-0.5 text-xs text-destructive">{errors[`inputs:${name}`]}</p>}
                    </TableCell>
                    <TableCell>
                      <TypeSelect label={`Type of ${name}`} value={decl?.type} disabled={!editable} onChange={(type) => setInput(name, { ...decl, type, default: undefined })} />
                    </TableCell>
                    <TableCell>
                      <Checkbox aria-label={`${name} is required`} disabled={!editable} checked={decl.required === true} onCheckedChange={(c) => setInput(name, { ...decl, required: c === true })} />
                    </TableCell>
                    <TableCell>
                      <CommitInput
                        aria-label={`Default of ${name}`}
                        className="h-8"
                        disabled={!editable}
                        value={valueText(decl.default)}
                        aria-invalid={`default:${name}` in errors ? true : undefined}
                        onCommit={(t) => {
                          const r = parseDefault(decl.type, t);
                          if (!r.ok) return setError(`default:${name}`, r.error);
                          setError(`default:${name}`, null);
                          setInput(name, { type: decl.type, required: decl.required, ...(r.value === undefined ? {} : { default: r.value }) });
                        }}
                      />
                      {errors[`default:${name}`] && <p className="mt-0.5 text-xs text-destructive">{errors[`default:${name}`]}</p>}
                    </TableCell>
                    <TableCell>
                      {editable && (
                        <Button size="icon-sm" variant="ghost" aria-label={`Remove input ${name}`} onClick={() => onChange({ inputs: withoutKey(fields.inputs, name) })}>
                          <Trash2Icon />
                        </Button>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </section>

      <section className="space-y-2" aria-label="Params">
        <div className="flex items-center justify-between">
          <h2 className={sectionTitleClass}>Params</h2>
          {editable && (
            <Button size="sm" variant="outline" data-testid="rule-param-add" onClick={() => setParam(freeName(fields.params, "param"), { type: "number", value: 0 })}>
              <PlusIcon />
              Add param
            </Button>
          )}
        </div>
        {Object.keys(fields.params).length === 0 ? (
          <p className="text-xs text-muted-foreground">No params. A param is a fixed value of the rule, such as a rate or a limit.</p>
        ) : (
          <div className="space-y-2" data-testid="rule-params">
            {Object.entries(fields.params).map(([name, decl]) => (
              <div key={name} data-testid="rule-param-row" className="flex flex-wrap items-start gap-2">
                <div>
                  <CommitInput aria-label={`Param name ${name}`} className="h-8 w-44 font-mono" disabled={!editable} value={name} aria-invalid={`params:${name}` in errors ? true : undefined} onCommit={(t) => rename("params", fields.params, name, t)} />
                  {errors[`params:${name}`] && <p className="mt-0.5 text-xs text-destructive">{errors[`params:${name}`]}</p>}
                </div>
                <TypeSelect label={`Type of ${name}`} value={decl?.type} disabled={!editable} onChange={(type) => setParam(name, { type, value: null })} />
                <div>
                  <CommitInput
                    aria-label={`Value of ${name}`}
                    className="h-8 w-48"
                    disabled={!editable}
                    value={valueText(decl.value)}
                    aria-invalid={`value:${name}` in errors ? true : undefined}
                    onCommit={(t) => {
                      const r = parseDefault(decl.type, t);
                      if (!r.ok) return setError(`value:${name}`, r.error);
                      setError(`value:${name}`, null);
                      setParam(name, { ...decl, value: r.value ?? null });
                    }}
                  />
                  {errors[`value:${name}`] && <p className="mt-0.5 text-xs text-destructive">{errors[`value:${name}`]}</p>}
                </div>
                {editable && (
                  <Button size="icon-sm" variant="ghost" aria-label={`Remove param ${name}`} onClick={() => onChange({ params: withoutKey(fields.params, name) })}>
                    <Trash2Icon />
                  </Button>
                )}
              </div>
            ))}
          </div>
        )}
      </section>

      <Field label="Output type" help={typeof fields.output.type === "string" ? undefined : "Edit this type on the JSON tab."}>
        <div data-testid="rule-output">
          <TypeSelect label="Output type" value={fields.output.type} disabled={!editable} onChange={(type) => onChange({ output: { type } })} />
        </div>
      </Field>
    </div>
  );
}
