"use client";

import * as React from "react";
import { Field } from "@wb/ui/blocks/field";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { Textarea } from "@wb/ui/components/textarea";
import type { ColumnDTO, FormDefinition } from "@wb/types";
import { boundColumn, looseningRules, submissionTypes } from "./bind";
import { allFields, parseDefinitionJson, updateSettings } from "./definition";
import { sectionTitleClass } from "@wb/ui/lib/typography";
import { cn } from "@wb/ui/lib/utils";

// A Select item needs a non-empty value: "Today" (no rules date) is this one.
const NO_AS_OF = "__today__";

/** Form settings, the Types panel (`toTypeScript` of the submitted schema) and the raw definition JSON. */
export function SettingsTab({ definition, columns, tableName, editable, onEdit, jsonDraft: draft, onJsonDraft: setDraft, onApplied }: {
  definition: FormDefinition;
  columns: readonly ColumnDTO[];
  tableName: string | null;
  editable: boolean;
  onEdit: (fn: (d: FormDefinition) => FormDefinition) => void;
  /** The unapplied JSON text; kept by the editor so switching tabs doesn't lose it. */
  jsonDraft: string | null;
  onJsonDraft: (text: string | null) => void;
  onApplied: () => void;
}) {
  const pretty = React.useMemo(() => JSON.stringify(definition, null, 2), [definition]);
  const parsed = draft === null ? null : parseDefinitionJson(draft);
  // Advisory only: the server refuses a loosening at publish.
  const loosening = React.useMemo(() => {
    if (!parsed?.ok) return [];
    return allFields(parsed.definition).flatMap((f) => {
      const col = boundColumn(f, columns);
      return col ? looseningRules(f, col).map((r) => `${f.key}: ${r}`) : [];
    });
  }, [parsed, columns]);
  const types = React.useMemo(() => submissionTypes(definition, columns), [definition, columns]);
  const set = (patch: Partial<FormDefinition["settings"]>) => onEdit((d) => updateSettings(d, patch));
  const dateFields = allFields(definition).filter((f) => f.type === "date" || f.type === "datetime");
  return (
    <div className="mx-auto max-w-3xl space-y-6 p-4" data-testid="settings-tab">
      <section className="grid grid-cols-2 gap-3">
        <Field label="Table">
          <p className="flex h-8 items-center text-sm" data-testid="form-table">{tableName ?? "Not bound to a table (run-local fields only)"}</p>
        </Field>
        <Field label="Layout" htmlFor="fs-layout">
          <Select value={definition.settings.layout} disabled={!editable} onValueChange={(v) => set({ layout: v as FormDefinition["settings"]["layout"] })}>
            <SelectTrigger id="fs-layout" className="w-full"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="single">Single page</SelectItem>
              <SelectItem value="steps">Steps</SelectItem>
              <SelectItem value="tabs">Tabs</SelectItem>
            </SelectContent>
          </Select>
        </Field>
        <Field label="Submit button label" htmlFor="fs-submit">
          <Input id="fs-submit" value={definition.settings.submit_label} disabled={!editable} onChange={(e) => set({ submit_label: e.target.value })} />
        </Field>
        {/* OPEN INTERFACE QUESTION: 02-interfaces.md types `settings.store_at` as `string | null` without saying what it names; edited as free text until O documents it. */}
        <Field label="Store at" htmlFor="fs-store" help="Advanced. Leave empty unless told otherwise.">
          <Input id="fs-store" value={definition.settings.store_at ?? ""} disabled={!editable} onChange={(e) => set({ store_at: e.target.value === "" ? null : e.target.value })} />
        </Field>
        <Field label="Save" htmlFor="fs-save" help="An edit form may save each change as it is made.">
          <Select value={definition.settings.save ?? "submit"} disabled={!editable} onValueChange={(v) => set({ save: v as "submit" | "change" })}>
            <SelectTrigger id="fs-save" className="w-full"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="submit">On submit</SelectItem>
              <SelectItem value="change">On each change</SelectItem>
            </SelectContent>
          </Select>
        </Field>
        <Field label="Rules date" htmlFor="fs-as-of" help="The rules the form calls run the version in force on this field's date. Without one, today's.">
          <Select value={definition.settings.as_of_field ?? NO_AS_OF} disabled={!editable} onValueChange={(v) => set({ as_of_field: v === NO_AS_OF ? null : v })}>
            <SelectTrigger id="fs-as-of" className="w-full"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value={NO_AS_OF}>Today</SelectItem>
              {dateFields.map((f) => (
                <SelectItem key={f.key} value={f.key}>{f.label ?? f.key} ({f.key})</SelectItem>
              ))}
              {definition.settings.as_of_field && !dateFields.some((f) => f.key === definition.settings.as_of_field) && <SelectItem value={definition.settings.as_of_field}>{definition.settings.as_of_field}</SelectItem>}
            </SelectContent>
          </Select>
        </Field>
      </section>

      <section>
        <h3 className={cn(sectionTitleClass, "mb-1")}>Types</h3>
        <p className="mb-2 text-xs text-muted-foreground">What a submission of this form looks like: bound columns plus run-local fields.</p>
        <pre data-testid="types-panel" className="overflow-x-auto rounded-md border bg-muted/30 p-3 font-mono text-xs">{types}</pre>
      </section>

      <section>
        <h3 className={cn(sectionTitleClass, "mb-1")}>Definition JSON</h3>
        <p className="mb-2 text-xs text-muted-foreground">The whole definition. Applying replaces it; publishing checks it against the table.</p>
        <Textarea
          aria-label="Definition JSON"
          data-testid="definition-json"
          className="h-64 font-mono text-xs"
          value={draft ?? pretty}
          readOnly={!editable}
          onChange={(e) => setDraft(e.target.value)}
        />
        {parsed && !parsed.ok && <p className="mt-1 text-xs text-destructive" role="alert">{parsed.message}</p>}
        {parsed?.ok && loosening.length > 0 && (
          <p className="mt-1 text-xs text-warning-foreground" data-testid="json-advisory">
            Looser than the column ({loosening.join(", ")}); publishing will refuse this.
          </p>
        )}
        {editable && draft !== null && (
          <div className="mt-2 flex gap-2">
            <Button
              size="sm"
              disabled={!parsed?.ok}
              onClick={() => {
                if (parsed?.ok) {
                  onEdit(() => parsed.definition);
                  onApplied();
                }
                setDraft(null);
              }}
            >
              Apply JSON
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setDraft(null)}>Discard changes</Button>
          </div>
        )}
      </section>
    </div>
  );
}
