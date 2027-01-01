"use client";

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import type { FormSummaryDTO, TransitionDTO } from "@wb/types";
import { Field } from "@wb/ui/blocks/field";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import type { MappingTarget, TypeSchema } from "@wb/types";
import { CommitInput } from "@wb/ui/blocks/commit-input";
import { nativeSelectClass } from "@wb/ui/lib/native-select";
import { SchemaEditor } from "../../functions/schema-editor";
import { schemaFromFields } from "../../functions/schema-fields";
import { formInputFields, withMapping } from "../form-fields";
import { SaveHint, useFormDefinition, useInspector } from "./shared";
import { useSaveChannel, useUnsavedFlag } from "./use-serial-save";
import { sectionTitleClass } from "@wb/ui/lib/typography";

const NO_FORM = "__none";
const EMPTY_INPUT: TypeSchema = schemaFromFields([]);

/** The form a person fills in to fire the transition, and where each of its fields lands. */
export function FormTab({ transition }: { transition: TransitionDTO }) {
  const i = useInspector(transition);
  const { wsId } = useWorkspace();
  const tableId = i.b.graph.workflow.tableId;
  const forms = useQuery({ queryKey: qk.forms(wsId), queryFn: () => i.platform.get<FormSummaryDTO[]>(`/v1/workspaces/${wsId}/forms`) });
  const { channel, snapshot } = useSaveChannel<{ formId: string | null }>(`form:${transition.id}`, {
    save: async (body) => {
      await i.platform.patch(`/v1/transitions/${transition.id}`, body);
      await i.saved();
    },
    onError: (e) => {
      i.onFailure(e);
      // A refused form: show the form the server still has.
      setFormId(channel.lastSaved()?.formId ?? transition.formId);
    },
    delayMs: 0,
  });
  const mappingsChannel = useSaveChannel<Record<string, MappingTarget>>(`mappings:${transition.id}`, {
    save: async (mappings) => {
      await i.platform.patch(`/v1/transitions/${transition.id}`, { mappings });
      await i.saved();
    },
    onError: i.onFailure,
    delayMs: 0,
  });
  const schemaChannel = useSaveChannel<TypeSchema>(`input-schema:${transition.id}`, {
    save: async (inputSchema) => {
      await i.platform.patch(`/v1/transitions/${transition.id}`, { inputSchema });
      await i.saved();
    },
    onError: i.onFailure,
  });
  const [schemaInvalid, setSchemaInvalid] = React.useState(false);
  // An invalid input-schema row is held back from saving: say so, so a layout switch does not drop it.
  useUnsavedFlag(`input-schema:${transition.id}`, schemaInvalid);
  const [, rerender] = React.useReducer((n: number) => n + 1, 0);
  const [formId, setFormId] = React.useState<string | null>(() => channel.pendingValue()?.formId ?? transition.formId);
  const { definition, isLoading } = useFormDefinition(formId);

  // Forms of the bound table (or of no table) with a published version.
  const offered = (forms.data ?? []).filter((f) => !f.archivedAt && f.publishedVersionId && (f.tableId === null || f.tableId === tableId));
  const columnKeys = (i.table?.columns ?? []).filter((c) => !c.deletedAt).map((c) => c.key);
  const mappings = mappingsChannel.channel.newest(transition.mappings);
  const fields = formInputFields(definition, columnKeys, mappings);
  const defaults = Object.fromEntries(formInputFields(definition, columnKeys, {}).map((f) => [f.key, f.target === "column" ? { column: f.to } : { run: f.to }])) as Record<string, MappingTarget>;
  // Built from the newest map at click time: a push while a save is in flight does not re-render, and the PATCH carries
  // the whole map. Just after a save lands the graph refetch has not re-rendered yet, so `newest` keeps the saved map.
  const retarget = (key: string, target: MappingTarget) => {
    const latest = mappingsChannel.channel.newest(transition.mappings);
    mappingsChannel.channel.push(withMapping(latest, key, target, defaults[key]!), transition.mappings);
    rerender();
  };
  const d = !i.editable;

  return (
    <div className="space-y-4" data-testid="form-tab">
      <Field label="Form" help="Published forms of this table, or of no table, are offered.">
        <Select
          value={formId ?? NO_FORM}
          disabled={d}
          onValueChange={(v) => {
            const next = v === NO_FORM ? null : v;
            setFormId(next);
            channel.push({ formId: next });
          }}
        >
          <SelectTrigger className="w-full" aria-label="Form">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={NO_FORM}>No form (input schema only)</SelectItem>
            {offered.map((f) => (
              <SelectItem key={f.id} value={f.id}>
                {f.name}
              </SelectItem>
            ))}
            {formId && !offered.some((f) => f.id === formId) && <SelectItem value={formId}>Current form</SelectItem>}
          </SelectContent>
        </Select>
      </Field>
      <SaveHint snapshot={snapshot} />
      {mappingsChannel.snapshot.status !== "idle" && (
        <div data-testid="mappings-status">
          <SaveHint snapshot={mappingsChannel.snapshot} />
        </div>
      )}
      {!formId && (
        <div className="space-y-1" data-testid="input-schema">
          <h3 className={sectionTitleClass}>What the caller sends</h3>
          <p className="text-xs text-muted-foreground">Without a form, the transition takes this input (from the API or another workflow).</p>
          <SchemaEditor
            label="Input"
            value={schemaChannel.channel.pendingValue() ?? transition.inputSchema ?? EMPTY_INPUT}
            editable={!d}
            onChange={(schema) => schemaChannel.channel.push(schema)}
            onInvalid={setSchemaInvalid}
          />
          {schemaInvalid && <p className="text-xs text-warning-foreground">Fix the highlighted fields to save this input.</p>}
          {schemaChannel.snapshot.status !== "idle" && (
            <div data-testid="schema-status">
              <SaveHint snapshot={schemaChannel.snapshot} />
            </div>
          )}
        </div>
      )}
      {formId && (
        <div className="space-y-1">
          <h3 className={sectionTitleClass}>Where each field goes</h3>
          {isLoading ? (
            <p className="text-xs text-muted-foreground">Loading fields…</p>
          ) : fields.length === 0 ? (
            <p className="text-xs text-muted-foreground">This form has no fields.</p>
          ) : (
            <ul className="divide-y rounded-md border text-xs">
              {fields.map((f) => (
                <li key={f.key} data-testid="form-field" className="flex flex-wrap items-center justify-between gap-2 px-2 py-1.5">
                  <span className="min-w-0 truncate">
                    {f.label} <code className="font-mono text-muted-foreground">{f.key}</code>
                  </span>
                  <span className="flex items-center gap-1.5">
                    <span data-testid={`form-field-target-${f.key}`} className={f.target === "run" ? "text-warning-foreground" : "text-muted-foreground"}>
                      {f.target === "column" ? `Column ${f.to}` : `Run-local (${f.to})`}
                    </span>
                    {!d && (
                      <>
                        <select
                          aria-label={`Where ${f.label} goes`}
                          className={nativeSelectClass}
                          value={f.target === "column" ? `column:${f.to}` : "run"}
                          onChange={(e) => retarget(f.key, e.target.value === "run" ? { run: f.key } : { column: e.target.value.slice("column:".length) })}
                        >
                          {columnKeys.map((c) => (
                            <option key={c} value={`column:${c}`}>
                              Column {c}
                            </option>
                          ))}
                          {f.target === "column" && !columnKeys.includes(f.to) && <option value={`column:${f.to}`}>Column {f.to}</option>}
                          <option value="run">Run-local</option>
                        </select>
                        {f.target === "run" && <CommitInput aria-label={`Run path for ${f.label}`} className="h-8 w-32" value={f.to} onCommit={(v) => v.trim() && retarget(f.key, { run: v.trim() })} />}
                      </>
                    )}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
