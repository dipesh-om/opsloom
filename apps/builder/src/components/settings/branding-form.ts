// The workspace theme form (UX-T1), as plain data (importable by `node --test`). The rest of `settings.branding`
// (name, logo, primary colour, host, tiles) is not edited here and is carried through unchanged, because the server
// replaces `branding` as a whole on update.
import { BrandingSchema, THEME_FONTS, type Branding, type ThemeFont, type WorkspaceSettings } from "@wb/types";

export type ThemeDraft = { textColor: string; pageBackground: string; font: ThemeFont | ""; gradientFrom: string; gradientTo: string };
export type ThemeErrors = Partial<Record<"textColor" | "pageBackground" | "font" | "gradient", string>>;

export const FONT_LABEL: Record<ThemeFont, string> = { geist: "Geist", dm_sans: "DM Sans", inter: "Inter" };
export const FONT_OPTIONS = THEME_FONTS.map((value) => ({ value, label: FONT_LABEL[value] }));

export const draftOf = (b: Branding | undefined): ThemeDraft => ({
  textColor: b?.textColor ?? "",
  pageBackground: b?.pageBackground ?? "",
  font: b?.font ?? "",
  gradientFrom: b?.gradient?.from ?? "",
  gradientTo: b?.gradient?.to ?? "",
});

export const isUnsaved = (base: ThemeDraft, draft: ThemeDraft): boolean => JSON.stringify(base) !== JSON.stringify(draft);

const norm = (v: string): string => v.trim().toLowerCase();

/** The branding to save: the stored one with the theme fields replaced by the draft (an empty field clears it). */
export function brandingOf(stored: Branding | undefined, d: ThemeDraft): Record<string, unknown> {
  const next: Record<string, unknown> = { ...stored };
  for (const k of ["textColor", "pageBackground", "font", "gradient"]) delete next[k];
  if (norm(d.textColor)) next.textColor = norm(d.textColor);
  if (norm(d.pageBackground)) next.pageBackground = norm(d.pageBackground);
  if (d.font) next.font = d.font;
  if (norm(d.gradientFrom) || norm(d.gradientTo)) next.gradient = { from: norm(d.gradientFrom), to: norm(d.gradientTo) };
  return next;
}

/** The server's own schema (contrast rules included), so the form never disagrees with it; messages by field. */
export function validate(stored: Branding | undefined, d: ThemeDraft): ThemeErrors {
  const out: ThemeErrors = {};
  const parsed = BrandingSchema.safeParse(brandingOf(stored, d));
  if (parsed.success) return out;
  for (const issue of parsed.error.issues) {
    const head = String(issue.path[0] ?? "");
    const key: keyof ThemeErrors | null = head === "textColor" || head === "pageBackground" || head === "font" ? head : head === "gradient" ? "gradient" : null;
    if (key && !out[key]) out[key] = issue.message;
  }
  return out;
}

/** The save body: only `settings.branding` (the server shallow-merges the other settings keys). */
export const updateOf = (stored: Branding | undefined, d: ThemeDraft): { settings: WorkspaceSettings } => ({ settings: { branding: brandingOf(stored, d) as Branding } });
