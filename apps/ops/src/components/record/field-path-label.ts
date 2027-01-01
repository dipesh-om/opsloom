import type { FormDefinition } from "@wb/forms/logic";

/**
 * A server error path (`email`, `items.0.qty`) as the words the form shows: "Contact › Email", "Order › Items › row 1 › Qty".
 * A key the definition does not have stays as it is, so nothing is hidden.
 */
export function fieldPathLabel(def: Pick<FormDefinition, "sections">, path: string): string {
  const segments = path.split(".");
  if (segments.length > 3) return path; // a shape the form never produces: keep it whole
  const [key, index, subKey] = segments;
  for (const section of def.sections ?? []) {
    const field = (section.fields ?? []).find((f) => f.key === key);
    if (!field) continue;
    const parts: (string | undefined)[] = [section.title || undefined, field.label || field.key];
    if (index !== undefined) {
      if (field.type !== "group" || !/^\d+$/.test(index)) return path;
      parts.push(`row ${Number(index) + 1}`);
      if (subKey) parts.push((field.fields ?? []).find((f) => f.key === subKey)?.label || subKey);
    }
    return parts.filter(Boolean).join(" › ");
  }
  return path;
}
