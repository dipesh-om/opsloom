import type { FieldType } from "@wb/types";

/**
 * Field types whose value belongs to ONE row: a file or photo is that row's own evidence, a location is where that row was
 * captured, a verification is a check made on that row, and a computed value is computed from the row it is shown for.
 * A form with any of them cannot be filled once and applied to many rows.
 */
export const PER_ROW_FIELD_TYPES: ReadonlySet<string> = new Set<FieldType>(["file", "photo_checklist", "location", "verification", "computed"]);

interface FieldLike {
  key: string;
  type?: string;
  fields?: readonly FieldLike[];
}

/** The keys of the per-row fields of a form (nested in groups too), in form order. A form that returns none can back a bulk-capable transition. */
export function perRowFields(definition: { sections: readonly { fields: readonly FieldLike[] }[] }): string[] {
  const out: string[] = [];
  const walk = (fields: readonly FieldLike[]): void => {
    for (const f of fields) {
      if (f.type !== undefined && PER_ROW_FIELD_TYPES.has(f.type)) out.push(f.key);
      if (f.fields) walk(f.fields);
    }
  };
  for (const s of definition.sections) walk(s.fields);
  return out;
}
