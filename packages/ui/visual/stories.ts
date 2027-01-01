// Pure helpers for the visual-regression spec (unit-tested in src/visual-coverage.test.ts).

export const PREVIEW_PORT = 57410;

/** Viewport matrix: matches the `viewport` options in .storybook/preview.tsx. */
export const PROJECTS = [
  { name: "phone", viewport: { width: 375, height: 812 } },
  { name: "tablet", viewport: { width: 1024, height: 768 } },
  { name: "desktop", viewport: { width: 1440, height: 900 } },
] as const;

/** Dark theme is captured at one viewport only, to keep the baseline count and repo size sane. */
export const DARK_PROJECTS: readonly string[] = ["tablet"];

/** Violet (the personal colour choice) is captured in light at one viewport only, one shot per story. */
export const VIOLET_PROJECTS: readonly string[] = ["tablet"];

export type Theme = "light" | "dark";
export type Palette = "graphite" | "violet";

interface IndexEntry { type?: string; id?: string }

/** Story ids from a Storybook index.json (v4/v5), docs entries skipped. Throws on an empty result so a run cannot pass vacuously. */
export function storyIdsFromIndex(index: { v?: number; entries?: Record<string, IndexEntry> }): string[] {
  if (!index || typeof index.entries !== "object" || index.entries === null) throw new Error("index.json has no entries object");
  const ids = Object.values(index.entries)
    .filter((e) => e.type === "story" && typeof e.id === "string")
    .map((e) => e.id as string);
  if (ids.length === 0) throw new Error("index.json contains no stories");
  return [...new Set(ids)].sort();
}

/** Iframe URL with the preview.tsx globals (theme, density, and palette for violet) applied. */
export function storyUrl(id: string, theme: Theme, density: "compact" | "comfortable" = "compact", palette: Palette = "graphite"): string {
  return `/iframe.html?id=${encodeURIComponent(id)}&viewMode=story&globals=theme:${theme};density:${density}${palette === "violet" ? ";palette:violet" : ""}`;
}

/** Baseline files (relative to __screenshots__) expected for a set of story ids: light at every project, dark at DARK_PROJECTS, violet at VIOLET_PROJECTS. */
export function expectedBaselines(ids: readonly string[]): string[] {
  const files: string[] = [];
  for (const id of ids) {
    for (const p of PROJECTS) files.push(`${p.name}/${id}.png`);
    for (const name of DARK_PROJECTS) files.push(`${name}/${id}--dark.png`);
    for (const name of VIOLET_PROJECTS) files.push(`${name}/${id}--violet.png`);
  }
  return files.sort();
}
