import { BrandingSchema, contrastBetween, type Branding } from "@wb/types";

// UX-T1: the workspace theme for the ops app. Only these tokens are themeable: primary, page text, page background,
// the font (allow-list) and a decorative gradient. Status colours, radius, spacing, type scale and muted text are not.

/** Font allow-list → the family variable. The shared `--font-sans` stack reads `--font-app-sans`, so that is the one swapped (it keeps the system fallbacks). A workspace with no font set gets the platform default, Plus Jakarta Sans; `geist` selects Geist explicitly. The families are committed woff2 files (packages/ui/fonts) declared by plain @font-face in packages/ui/src/styles/fonts.css, which keeps the real names (the variables are "Geist", "DM Sans", "Inter"; next/font/local would name them `dmSans`). */
const FONT_STACK: Record<string, string | null> = {
  geist: "var(--font-geist-sans)",
  dm_sans: "var(--font-dm-sans)",
  inter: "var(--font-inter)",
};

/** The stored branding if it passes the shared schema (contrast rules included), else `null`: a bad theme is ignored whole. */
export function themeOf(settings: unknown): Branding | null {
  const raw = settings && typeof settings === "object" ? (settings as { branding?: unknown }).branding : undefined;
  if (raw === undefined) return null;
  const parsed = BrandingSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

// Dark mode (UX-T1). The stored colours are authored for light, so dark is derived, and every derived value is checked
// against the dark surfaces; a value that cannot pass is dropped and the platform's dark default stays.
// sRGB approximations of packages/ui globals.css `.dark`, Graphite (--background, --card, --foreground, --muted-foreground). Violet dark is within 0.05 of the same contrast.
const DARK_BACKGROUND = "#111113";
const DARK_CARD = "#19191c";
const DARK_FOREGROUND = "#f4f4f6";
const DARK_MUTED = "#a1a1aa";
const INK = "#0a0a0a";
const MIN_TEXT = 4.5;
const MIN_UI = 3;

const toRgb = (hex: string): [number, number, number] => {
  const n = Number.parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};
const toHex = (rgb: number[]): string => `#${rgb.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("")}`;
/** `amount` of `to` mixed into `from` (both `#rrggbb`). */
export function mix(from: string, to: string, amount: number): string {
  const [a, b] = [toRgb(from), toRgb(to)];
  return toHex(a.map((v, i) => v + (b[i]! - v) * amount));
}

/** The page background in dark mode: the light one pulled almost to black, keeping its tint. Dropped if text on it would fail. */
export function darkBackgroundOf(pageBackground: string | undefined): string | null {
  if (!pageBackground) return null;
  const bg = mix(pageBackground, "#000000", 0.92);
  const ok = contrastBetween(DARK_FOREGROUND, bg) >= MIN_TEXT && contrastBetween(DARK_MUTED, bg) >= MIN_TEXT && contrastBetween(DARK_FOREGROUND, DARK_CARD) >= MIN_TEXT;
  return ok ? bg : null;
}

/** Text colour that reads on `bg` (white or near-black), or null when neither reaches 4.5:1. */
export function readableOn(bg: string): string | null {
  const best = contrastBetween("#ffffff", bg) >= contrastBetween(INK, bg) ? "#ffffff" : INK;
  return contrastBetween(best, bg) >= MIN_TEXT ? best : null;
}

/**
 * The primary colour for dark mode: the brand colour, lightened step by step until it stands out from the dark page (3:1)
 * and the label on it (white or near-black) still reads (4.5:1). null keeps the platform's dark primary.
 */
export function darkPrimaryOf(primary: string | undefined, surface: string = DARK_BACKGROUND): { color: string; on: string } | null {
  if (!primary) return null;
  for (let step = 0; step <= 6; step++) {
    const color = step === 0 ? primary : mix(primary, "#ffffff", step * 0.1);
    const on = readableOn(color);
    if (on && contrastBetween(color, surface) >= MIN_UI && contrastBetween(color, DARK_CARD) >= MIN_UI) return { color, on };
  }
  return null;
}

/**
 * The `<style>` text for the theme, "" when nothing is set. Light: primary, text, page background. Dark (`.dark`): primary and
 * page background derived and re-guarded as above; the text colour is not themed (the dark default foreground is used).
 * Font and gradient apply in both. Only validated `#rrggbb` values and allow-listed font keys are emitted or derived from,
 * so nothing can break out of a declaration.
 */
export function themeCss(b: Branding | null): string {
  if (!b) return "";
  const shared: string[] = [];
  const stack = b.font ? FONT_STACK[b.font] : null;
  if (stack) shared.push(`--font-app-sans:${stack}`);
  if (b.gradient) shared.push(`--brand-gradient:linear-gradient(90deg,${b.gradient.from},${b.gradient.to})`);

  const light: string[] = [];
  if (b.primaryColor) light.push(`--primary:${b.primaryColor}`, `--primary-foreground:#ffffff`, `--ring:${b.primaryColor}`, `--sidebar-primary:${b.primaryColor}`, `--sidebar-primary-foreground:#ffffff`);
  if (b.textColor) light.push(`--foreground:${b.textColor}`, `--card-foreground:${b.textColor}`);
  if (b.pageBackground) light.push(`--background:${b.pageBackground}`);

  const dark: string[] = [];
  const bg = darkBackgroundOf(b.pageBackground);
  if (bg) dark.push(`--background:${bg}`);
  const p = darkPrimaryOf(b.primaryColor, bg ?? DARK_BACKGROUND);
  if (p) dark.push(`--primary:${p.color}`, `--primary-foreground:${p.on}`, `--ring:${p.color}`, `--sidebar-primary:${p.color}`, `--sidebar-primary-foreground:${p.on}`);

  return [
    // `:root:root` and the `[data-palette]` twin out-rank the shared Violet blocks (`.dark[data-palette="violet"]`, 0,2,0), so a workspace theme wins in every colour choice whatever the order of the style tags
    shared.length ? `:root:root{${shared.join(";")}}` : "",
    light.length ? `:root:not(.dark){${light.join(";")}}` : "",
    dark.length ? `:root.dark,:root.dark[data-palette]{${dark.join(";")}}` : "",
  ].join("");
}
