// The publish/check problems list: `{path, message}` from `POST …/check` and from a refused publish
// (`invalid_definition`). Pure: maps a problem's path to the field it is about so the list can select it.
import type { FormDefinition } from "@wb/types";

export type Problem = { path: string; message: string };

/**
 * The field key a problem path points at. Tolerates `sections.0.fields.1.column`, `sections[0].fields[1]` and
 * `fields.amount.column`; anything else has no target.
 * OPEN INTERFACE QUESTION: 02-interfaces.md gives `path: string` for FormCheckReport problems without a syntax;
 * this reads the dotted/bracket index form and a `fields.<key>` form.
 */
export function problemFieldKey(def: FormDefinition, path: string): string | null {
  const parts = path.replace(/\[(\d+)\]/g, ".$1").split(".").filter(Boolean);
  const si = parts.indexOf("sections");
  if (si >= 0 && /^\d+$/.test(parts[si + 1] ?? "") && parts[si + 2] === "fields" && /^\d+$/.test(parts[si + 3] ?? "")) {
    return def.sections[Number(parts[si + 1])]?.fields[Number(parts[si + 3])]?.key ?? null;
  }
  const fi = parts.indexOf("fields");
  const named = fi >= 0 ? parts[fi + 1] : undefined;
  if (named && def.sections.some((s) => s.fields.some((f) => f.key === named))) return named;
  return null;
}

/** The title shown above the list: a count, or the all-clear. */
export function problemsSummary(problems: readonly Problem[]): string {
  return problems.length === 0 ? "No problems" : problems.length === 1 ? "1 problem" : `${problems.length} problems`;
}

/** What a panel's source can point at in the form's table: link columns (keys), `step_form` related views (keys), the form's action ids. */
export type PanelContext = { linkColumns: readonly string[]; views: readonly string[]; actions: readonly string[] };

/** Panels whose source is missing or points at something that is not there. The server's check is the final word; this shows it while editing. */
export function localPanelProblems(def: FormDefinition, ctx: PanelContext): Problem[] {
  const out: Problem[] = [];
  def.sections.forEach((sec, si) => {
    sec.fields.forEach((f, fi) => {
      if (f.type !== "panel") return;
      const path = `sections.${si}.fields.${fi}.rules.source`;
      const source = (f.rules as { source?: { kind?: string; column?: string; view?: string; action?: string } } | undefined)?.source;
      if (!source?.kind) out.push({ path, message: "Choose where this panel reads from." });
      else if (source.kind === "link" && !ctx.linkColumns.includes(source.column ?? "")) out.push({ path, message: `"${source.column ?? ""}" is not a link column of this table.` });
      else if (source.kind === "view" && !ctx.views.includes(source.view ?? "")) out.push({ path, message: `"${source.view ?? ""}" is not a related view placed on the form step.` });
      else if (source.kind === "action" && !ctx.actions.includes(source.action ?? "")) out.push({ path, message: `"${source.action ?? ""}" is not an action of this form.` });
    });
  });
  return out;
}
