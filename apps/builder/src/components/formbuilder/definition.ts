// Pure edits of a schema_version 3 FormDefinition (the builder's state transitions). Every function returns a new
// definition (or the same one when nothing changes) and never mutates its input.
import { FormDefinitionSchema } from "@wb/types";
import type { FieldType, FormDefinition, FormField, FormSection } from "@wb/types";

export function emptyDefinition(): FormDefinition {
  return {
    schema_version: 3,
    settings: { store_at: null, submit_label: "Submit", layout: "single" },
    sections: [{ id: "s1", title: "Section 1", description: null, columns: 1, visible_if: null, fields: [] }],
    actions: [],
  };
}

export const allFields = (def: FormDefinition): FormField[] => def.sections.flatMap((s) => s.fields);

/** `text_1`, `text_2`, … (a field key is `^[a-z][a-z0-9_]{0,62}$`); `taken` are the keys in the form. */
function uniqueFieldKey(base: string, taken: readonly string[]): string {
  if (!taken.includes(base)) return base;
  let n = 2;
  while (taken.includes(`${base}_${n}`)) n++;
  return `${base}_${n}`;
}

function nextSectionId(def: FormDefinition): string {
  let n = 1;
  while (def.sections.some((s) => s.id === `s${n}`)) n++;
  return `s${n}`;
}

const mapSection = (def: FormDefinition, id: string, fn: (s: FormSection) => FormSection): FormDefinition => ({
  ...def,
  sections: def.sections.map((s) => (s.id === id ? fn(s) : s)),
});

/** Changes one section's title and/or collapsed flag. `collapsed: false` removes the key, so an untouched form's JSON does not change. */
export function updateSection(def: FormDefinition, id: string, patch: { title?: string; collapsed?: boolean }): FormDefinition {
  if (!def.sections.some((s) => s.id === id)) return def;
  return mapSection(def, id, (s) => {
    const { collapsed: _drop, ...rest } = s;
    const title = patch.title ?? s.title;
    const collapsed = patch.collapsed ?? s.collapsed;
    return { ...rest, title, ...(collapsed ? { collapsed: true } : {}) };
  });
}

/** Inserts `field` into a section (at `index`, else the end); a taken key gets a numeric suffix. */
export function insertField(def: FormDefinition, sectionId: string, field: FormField, index?: number): { def: FormDefinition; key: string } {
  if (!def.sections.some((s) => s.id === sectionId)) return { def, key: field.key };
  const key = uniqueFieldKey(field.key, allFields(def).map((f) => f.key));
  const placed = key === field.key ? field : { ...field, key };
  return {
    key,
    def: mapSection(def, sectionId, (s) => {
      const fields = [...s.fields];
      fields.splice(index === undefined ? fields.length : Math.max(0, Math.min(index, fields.length)), 0, placed);
      return { ...s, fields };
    }),
  };
}

/** Replaces a field entirely (used when a rule is cleared: `undefined` props must disappear, not linger). */
export function replaceField(def: FormDefinition, key: string, field: FormField): FormDefinition {
  return {
    ...def,
    sections: def.sections.map((s) => (s.fields.some((f) => f.key === key) ? { ...s, fields: s.fields.map((f) => (f.key === key ? field : f)) } : s)),
  };
}

/** Where a field sits (its section and place there), so a removal can be put back exactly. */
export function locateField(def: FormDefinition, key: string): { sectionId: string; index: number; field: FormField } | null {
  for (const s of def.sections) {
    const index = s.fields.findIndex((f) => f.key === key);
    if (index >= 0) return { sectionId: s.id, index, field: s.fields[index]! };
  }
  return null;
}

/** Why a removed field cannot be put back as it was: its section is gone, or its key was taken by another field since. */
export function restoreRefusal(def: FormDefinition, at: { sectionId: string; field: FormField }): "section" | "key" | null {
  if (!def.sections.some((s) => s.id === at.sectionId)) return "section";
  return allFields(def).some((f) => f.key === at.field.key) ? "key" : null;
}

export function removeField(def: FormDefinition, key: string): FormDefinition {
  return { ...def, sections: def.sections.map((s) => (s.fields.some((f) => f.key === key) ? { ...s, fields: s.fields.filter((f) => f.key !== key) } : s)) };
}

/** Moves a field up or down inside its section. */
export function moveField(def: FormDefinition, key: string, dir: -1 | 1): FormDefinition {
  return {
    ...def,
    sections: def.sections.map((s) => {
      const i = s.fields.findIndex((f) => f.key === key);
      const j = i + dir;
      if (i < 0 || j < 0 || j >= s.fields.length) return s;
      const fields = [...s.fields];
      [fields[i], fields[j]] = [fields[j]!, fields[i]!];
      return { ...s, fields };
    }),
  };
}

/** Moves a field to `index` of another (or the same) section. */
export function placeField(def: FormDefinition, key: string, toSectionId: string, index: number): FormDefinition {
  const field = allFields(def).find((f) => f.key === key);
  if (!field || !def.sections.some((s) => s.id === toSectionId)) return def;
  const own = def.sections.find((s) => s.id === toSectionId)!.fields.findIndex((f) => f.key === key);
  if (own >= 0 && index === own) return def; // dropped onto its own slot
  const without = { ...def, sections: def.sections.map((s) => ({ ...s, fields: s.fields.filter((f) => f.key !== key) })) };
  return insertField(without, toSectionId, field, index).def;
}

/** The sections a field can be moved to (every section but its own), for the "Move to section" menu. */
export function otherSections(def: FormDefinition, key: string): { id: string; title: string }[] {
  return def.sections.flatMap((s, i) => (s.fields.some((f) => f.key === key) ? [] : [{ id: s.id, title: `${i + 1}. ${s.title || s.id}` }]));
}

export function addSection(def: FormDefinition): { def: FormDefinition; id: string } {
  const id = nextSectionId(def);
  return {
    id,
    def: { ...def, sections: [...def.sections, { id, title: `Section ${id.slice(1)}`, description: null, columns: 1, visible_if: null, fields: [] }] },
  };
}

export function updateSettings(def: FormDefinition, patch: Partial<FormDefinition["settings"]>): FormDefinition {
  return { ...def, settings: { ...def.settings, ...patch } };
}

/** The column keys that already have a bound field. */
export function boundColumnKeys(def: FormDefinition): Set<string> {
  return new Set(allFields(def).flatMap((f) => (f.column === undefined ? [] : [f.column])));
}

export type ParsedDefinition = { ok: true; definition: FormDefinition } | { ok: false; message: string };

/** Shape problems the schema allows but the builder can't edit: no sections, duplicate section ids or field keys. */
function structureProblem(def: FormDefinition): string | null {
  if (def.sections.length === 0) return "sections: a form needs at least one section";
  const ids = new Set<string>();
  for (const s of def.sections) {
    if (ids.has(s.id)) return `sections: duplicate section id "${s.id}"`;
    ids.add(s.id);
  }
  const keys = new Set<string>();
  for (const f of allFields(def)) {
    if (keys.has(f.key)) return `fields: duplicate field key "${f.key}"`;
    keys.add(f.key);
  }
  return null;
}

/** The raw-JSON editor's parse: JSON syntax, then the shape (`schema_version` 3). Publish-time rules stay on the server. */
export function parseDefinitionJson(text: string): ParsedDefinition {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : "Invalid JSON" };
  }
  const parsed = FormDefinitionSchema.safeParse(raw);
  if (parsed.success) {
    const structural = structureProblem(parsed.data);
    return structural ? { ok: false, message: structural } : { ok: true, definition: parsed.data };
  }
  const i = parsed.error.issues[0];
  return { ok: false, message: i ? `${i.path.join(".") || "definition"}: ${i.message}` : "Invalid definition" };
}


/** A new unbound field of `type` with a unique key and a default label. */
export function newField(type: FieldType, label: string, taken: readonly string[], extra: Partial<FormField> = {}): FormField {
  let n = 1;
  while (taken.includes(`${type}_${n}`)) n++;
  return { key: `${type}_${n}`, type, label, ...extra };
}
