// The definition the form preview renders: the stored v3 definition bound to the table's columns by `resolveDefinition`
// (the same call the server makes), with one preview-only change: a preview never uploads, so a file field (also inside a
// group), a photo checklist, a panel (the host reads for it) and a verification field (which would call the integration) become notes instead of inputs. `inertExecute`
// is passed to the renderer as well, so nothing in a preview can reach `POST /v1/integrations/execute`.
import { resolveDefinition } from "@wb/forms/logic";
import type { ExecuteFn } from "@wb/forms";
import type { ColumnDTO, FormDefinition, FormField } from "@wb/types";

/** An executor that never leaves the browser: every call is refused. */
export const inertExecute: ExecuteFn = async () => ({ call_id: null, ok: false, status: null, output: null, error: "Calls are disabled in the preview" });

/** What a panel shows, for the preview note. */
function panelNote(f: FormField): string {
  const source = (f.rules as { source?: { kind?: string } } | undefined)?.source;
  return source?.kind === "link" ? "the linked record" : source?.kind === "view" ? "the related view" : source?.kind === "action" ? "the action result" : "its source";
}

function noFileInput(f: FormField): FormField {
  if (f.type === "file") return { key: f.key, type: "display", label: f.label, rules: { text: `${f.label ?? f.key}: file uploads are disabled in the preview.` } };
  if (f.type === "verification") return { key: f.key, type: "display", label: f.label, rules: { text: `${f.label ?? f.key}: verification calls are disabled in the preview.` } };
  if (f.type === "photo_checklist") return { key: f.key, type: "display", label: f.label, rules: { text: `${f.label ?? f.key}: photo uploads are disabled in the preview.` } };
  if (f.type === "panel") return { key: f.key, type: "display", label: f.label, rules: { text: `${f.label ?? f.key}: ${panelNote(f)} shows here in the live form.` } };
  return f.fields ? { ...f, fields: f.fields.map(noFileInput) } : f;
}

export function previewDefinition(def: FormDefinition, columns: readonly ColumnDTO[]): FormDefinition {
  const bound = resolveDefinition(def, [...columns]);
  return { ...bound, sections: bound.sections.map((s) => ({ ...s, fields: s.fields.map(noFileInput) })) };
}
