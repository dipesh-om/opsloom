// Governance (DESIGN.md §4.8, §5): every covered primitive has a CSF3 story file with a "Stress" story, and the shared
// stress fixtures really are as nasty as they claim (80 unbroken characters, a pseudo-locale of >= 140% length).
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { LONG_UNBROKEN, pseudoLocale, PSEUDO_LABEL, STRESS_LABEL_BASE } from "./stories/stress-fixtures.ts";

const SRC = dirname(fileURLToPath(import.meta.url));

/** Components that must ship a Stress story. Add to this list when a new primitive lands. */
const COVERED = [
  "blocks/toolbar",
  "blocks/truncated-text",
  "blocks/page-header",
  "blocks/empty-state",
  "blocks/error-state",
  "blocks/status-badge",
  "blocks/field",
  "blocks/data-grid",
  "components/button",
  "components/badge",
  "components/dialog",
];

/** Components with no story yet, each with the reason. A new .tsx must land in COVERED or here: no silent gaps. */
const EXEMPT: Record<string, string> = {
  "blocks/init-scripts": "no visual output: an inline script; its logic is tested in init-model.test.ts, theme-model.test.ts and palette-model.test.ts",
  "blocks/server-script": "no visual output: wraps an inline script in a hidden element",
  "blocks/palette": "no visual output: a hook; its logic is tested in palette-model.test.ts",
  "blocks/charts": "recharts wrapper; needs a chart-specific story pass",
  "blocks/page-header-actions": "priority overflow shared with Toolbar; exercised through page-header",
  "blocks/combobox": "story queued for the next UX-DS2 stories PR (popover + async options)",
  "blocks/commit-input": "story queued for the next UX-DS2 stories PR (inline edit)",
  "blocks/condition-editor": "story queued for the next UX-DS2 stories PR (large composite)",
  "blocks/confirm": "story queued for the next UX-DS2 stories PR (wraps alert-dialog)",
  "blocks/copy-button": "story queued for the next UX-DS2 stories PR (clipboard)",
  "blocks/designer-shell": "app shell composite; covered by e2e",
  "blocks/icon-button": "story queued for the next UX-DS2 stories PR",
  "blocks/json-editor": "Monaco-backed; story queued for the next UX-DS2 stories PR",
  "blocks/key-value": "story queued for the next UX-DS2 stories PR",
  "blocks/mobile-sidebar-trigger": "needs SidebarProvider context",
  "blocks/role-picker": "story queued for the next UX-DS2 stories PR",
  "blocks/theme-provider": "provider, no UI",
  "blocks/theme-toggle": "story queued for the next UX-DS2 stories PR",
  "blocks/user-avatar": "story queued for the next UX-DS2 stories PR",
  "components/alert-dialog": "story queued for the next UX-DS2 stories PR (see dialog)",
  "components/avatar": "story queued for the next UX-DS2 stories PR",
  "components/breadcrumb": "exercised through page-header",
  "components/checkbox": "story queued for the next UX-DS2 stories PR",
  "components/collapsible": "story queued for the next UX-DS2 stories PR",
  "components/command": "story queued for the next UX-DS2 stories PR",
  "components/context-menu": "story queued for the next UX-DS2 stories PR",
  "components/dropdown-menu": "story queued for the next UX-DS2 stories PR",
  "components/input": "exercised through field stories",
  "components/label": "exercised through field stories",
  "components/popover": "story queued for the next UX-DS2 stories PR",
  "components/radio-group": "story queued for the next UX-DS2 stories PR",
  "components/select": "story queued for the next UX-DS2 stories PR",
  "components/separator": "no text content",
  "components/sheet": "story queued for the next UX-DS2 stories PR (see dialog)",
  "components/sidebar": "needs SidebarProvider context",
  "components/skeleton": "no text content",
  "components/sonner": "toast host; story queued for the next UX-DS2 stories PR",
  "components/switch": "story queued for the next UX-DS2 stories PR",
  "components/table": "exercised through data-grid",
  "components/tabs": "story queued for the next UX-DS2 stories PR",
  "components/textarea": "story queued for the next UX-DS2 stories PR",
  "components/toggle-group": "story queued for the next UX-DS2 stories PR",
  "components/toggle": "story queued for the next UX-DS2 stories PR",
  "components/tooltip": "story queued for the next UX-DS2 stories PR",
};

/** Stress stories that have no `play` assertion yet (axe only), each with the reason. Everything else must assert layout in `play`. */
const PLAY_EXEMPT: Record<string, string> = {
  "blocks/empty-state": "axe only; layout assertion at 375px queued for the next UX-DS2 stories PR",
  "blocks/error-state": "axe only; layout assertion at 375px queued for the next UX-DS2 stories PR",
  "blocks/page-header": "axe only; 80-character crumb at 375px needs a layout assertion (next UX-DS2 stories PR)",
  "blocks/status-badge": "inline pill in a wrapping row; cannot overflow",
  "components/badge": "inline pill in a wrapping row; cannot overflow",
  "components/button": "stress button sits in a fixed-width parent; layout assertion queued for the next UX-DS2 stories PR",
  "components/dialog": "portaled content; layout assertion queued for the next UX-DS2 stories PR",
};

/** Strips block and line comments so a commented-out export or helper reference cannot satisfy a check. */
function stripComments(code: string): string {
  return code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
}

/** Source of `export const Stress... = { ... };` up to the next top-level `export` (or end of file). */
function stressBody(src: string): string | null {
  const m = /export const \w*Stress\w*\s*[:=]/.exec(src);
  if (!m) return null;
  const rest = src.slice(m.index + m[0].length);
  const next = rest.search(/^export\s/m);
  return next === -1 ? rest : rest.slice(0, next);
}

describe("[builder-ui] storybook stress-story coverage", () => {
  for (const c of COVERED) {
    test(`${c} has a .stories.tsx with a Stress story`, () => {
      assert.ok(existsSync(join(SRC, `${c}.tsx`)), `${c}.tsx should exist`);
      const file = join(SRC, `${c}.stories.tsx`);
      assert.ok(existsSync(file), `${c}.stories.tsx is missing`);
      const src = stripComments(readFileSync(file, "utf8"));
      assert.match(src, /export const \w*Stress\w*\s*[:=]/, `${c}.stories.tsx must export a story whose name contains "Stress"`);
      assert.match(src, /export const Default\s*[:=]/, `${c}.stories.tsx must export a Default story`);
      assert.match(src, /from\s+["']\.\.\/stories\/stress-fixtures["']/, `${c}.stories.tsx must import ../stories/stress-fixtures`);
      const body = stressBody(src);
      assert.ok(body, "Stress story body not found");
      assert.match(body, /\b(?:LONG_UNBROKEN|PSEUDO_LABEL|stress[A-Z]\w*)\b/, `${c}: the Stress story must use LONG_UNBROKEN, PSEUDO_LABEL or a stress* helper`);
      if (!(c in PLAY_EXEMPT)) assert.match(body, /\bplay\s*:/, `${c}: the Stress story needs a play function that asserts layout, or an entry in PLAY_EXEMPT with a reason`);
    });
  }

  test("PLAY_EXEMPT only lists covered primitives whose Stress story really has no play", () => {
    for (const c of Object.keys(PLAY_EXEMPT)) {
      assert.ok(COVERED.includes(c), `${c} is in PLAY_EXEMPT but not COVERED`);
      const body = stressBody(stripComments(readFileSync(join(SRC, `${c}.stories.tsx`), "utf8"))) ?? "";
      assert.doesNotMatch(body, /\bplay\s*:/, `${c} now has a play function: remove it from PLAY_EXEMPT`);
    }
  });

  test("every component and block is COVERED or explicitly EXEMPT", () => {
    const all: string[] = [];
    for (const dir of ["components", "blocks"]) {
      for (const f of readdirSync(join(SRC, dir))) {
        if (f.endsWith(".tsx") && !f.endsWith(".stories.tsx")) all.push(`${dir}/${f.slice(0, -4)}`);
      }
    }
    const unlisted = all.filter((c) => !COVERED.includes(c) && !(c in EXEMPT));
    assert.deepEqual(unlisted, [], `add a Stress story and list in COVERED, or list in EXEMPT with a reason: ${unlisted.join(", ")}`);
    const stale = [...COVERED, ...Object.keys(EXEMPT)].filter((c) => !all.includes(c));
    assert.deepEqual(stale, [], `listed but no such file: ${stale.join(", ")}`);
    const both = COVERED.filter((c) => c in EXEMPT);
    assert.deepEqual(both, [], `in both COVERED and EXEMPT: ${both.join(", ")}`);
  });

  test("LONG_UNBROKEN is 80 characters with no whitespace", () => {
    assert.equal(LONG_UNBROKEN.length, 80);
    assert.doesNotMatch(LONG_UNBROKEN, /\s/);
  });

  test("pseudoLocale is accented and at least 140% of the source length", () => {
    const out = pseudoLocale(STRESS_LABEL_BASE);
    assert.ok(out.length >= Math.ceil(STRESS_LABEL_BASE.length * 1.4), `${out.length} < 140% of ${STRESS_LABEL_BASE.length}`);
    assert.match(out, /[À-ž]/);
    assert.equal(PSEUDO_LABEL, out);
    assert.ok(pseudoLocale("Save").length >= 6);
  });
});
