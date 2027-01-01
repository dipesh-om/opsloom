// A transition form's fields and where each one lands, for the Form tab and the condition editor's `input.*` paths.
import type { FormDefinition, FormField, MappingTarget } from "@wb/types";
import type { ConditionPath } from "@wb/ui/blocks/condition-editor";

export type InputField = { key: string; label: string; target: "column" | "run"; /** Column key, or run context path. */ to: string };

function leaves(fields: FormField[]): FormField[] {
  return fields.flatMap((f) => (f.fields?.length ? leaves(f.fields) : [f]));
}

/** Every input field of the form, in order. */
export function formFields(def: FormDefinition | null): FormField[] {
  return def ? leaves(def.sections.flatMap((s) => s.fields)) : [];
}

/**
 * Where each form field's value goes: an explicit `mappings` entry, else the bound table column named by the field's
 * `column` (or, without it, the field's key) when that column exists, else the run's own context ("run-local").
 */
export function formInputFields(def: FormDefinition | null, columnKeys: string[], mappings: Record<string, MappingTarget>): InputField[] {
  return formFields(def).map((f) => {
    const label = f.label ?? f.key;
    const m = mappings[f.key];
    if (m) return "column" in m ? { key: f.key, label, target: "column", to: m.column } : { key: f.key, label, target: "run", to: m.run };
    const column = f.column ?? f.key;
    return columnKeys.includes(column) ? { key: f.key, label, target: "column", to: column } : { key: f.key, label, target: "run", to: f.key };
  });
}

/** `input.<field>` for the form's fields (the transition's input, as conditions and checks see it). */
export function inputConditionPaths(def: FormDefinition | null): ConditionPath[] {
  return formFields(def).map((f) => ({ path: `input.${f.key}`, label: f.label ?? f.key }));
}

/** `mappings` with the form field `key` sent to `target`; a target equal to the field's default is dropped so the stored map stays minimal. */
export function withMapping(mappings: Record<string, MappingTarget>, key: string, target: MappingTarget, fallback: MappingTarget): Record<string, MappingTarget> {
  const next = { ...mappings };
  if (JSON.stringify(target) === JSON.stringify(fallback)) delete next[key];
  else next[key] = target;
  return next;
}
