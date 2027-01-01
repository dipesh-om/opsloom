import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

describe("[builder-ui] design tokens (contrast, density)", () => {
  /** Parses globals.css and asserts the WCAG pairs from DESIGN.md §1, so a token cannot regress silently. */
  const css = readFileSync(new URL("./globals.css", import.meta.url), "utf8");

  function block(selector: string): Record<string, string> {
    const start = css.indexOf(`\n${selector} {`);
    assert.ok(start >= 0, `block ${selector} not found`);
    const end = css.indexOf("\n}", start);
    const out: Record<string, string> = {};
    for (const m of css.slice(start, end).matchAll(/--([\w-]+):\s*([^;]+);/g)) out[m[1]!] = m[2]!.trim();
    return out;
  }

  const light = block(":root");
  const dark = { ...light, ...block(".dark") };
  const violet = block('[data-palette="violet"]');
  const violetDark = block('.dark[data-palette="violet"]');
  const MODES = [
    ["light", light],
    ["dark", dark],
    ["violet light", { ...light, ...violet }],
    ["violet dark", { ...dark, ...violet, ...violetDark }],
  ] as const;

  test("violet dark redefines every token violet light sets", () => {
    assert.deepEqual(Object.keys(violetDark).sort(), Object.keys(violet).sort());
    assert.ok(Object.keys(violet).length >= 28, "violet sets the whole tinted set");
  });

  type RGB = [number, number, number];

  /** oklch(L C H [/ A]) to linear sRGB, composited over `over` when alpha < 1. */
  function parse(value: string, vars: Record<string, string>, over?: RGB): RGB {
    const ref = value.match(/^var\(--([\w-]+)\)$/);
    if (ref) return parse(vars[ref[1]!]!, vars, over);
    const m = value.match(/^oklch\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+)(%?))?\s*\)$/);
    assert.ok(m, `cannot parse colour ${value}`);
    const L = Number(m[1]);
    const C = Number(m[2]);
    const h = (Number(m[3]) * Math.PI) / 180;
    const a = m[4] === undefined ? 1 : m[5] ? Number(m[4]) / 100 : Number(m[4]);
    const A = C * Math.cos(h);
    const B = C * Math.sin(h);
    const l = (L + 0.3963377774 * A + 0.2158037573 * B) ** 3;
    const mm = (L - 0.1055613458 * A - 0.0638541728 * B) ** 3;
    const s = (L - 0.0894841775 * A - 1.291485548 * B) ** 3;
    const lin: RGB = [
      4.0767416621 * l - 3.3077115913 * mm + 0.2309699292 * s,
      -1.2684380046 * l + 2.6097574011 * mm - 0.3413193965 * s,
      -0.0041960863 * l - 0.7034186147 * mm + 1.707614701 * s,
    ].map((x) => Math.min(1, Math.max(0, x))) as RGB;
    if (a >= 1 || !over) return lin;
    // Browsers blend in gamma-encoded sRGB, so encode, mix, then go back to linear.
    const enc = (x: number) => (x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055);
    const dec = (x: number) => (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4);
    return lin.map((x, i) => dec(enc(x) * a + enc(over[i]!) * (1 - a))) as RGB;
  }

  function luminance([r, g, b]: RGB) {
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }

  function ratio(vars: Record<string, string>, fg: string, bg: string) {
    const back = parse(vars[bg]!, vars);
    const a = luminance(parse(vars[fg]!, vars, back));
    const b = luminance(back);
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  }

  const CVD = {
    protan: [[0.152286, 1.052583, -0.204868], [0.114503, 0.786281, 0.099216], [-0.003882, -0.048116, 1.051998]],
    deutan: [[0.367322, 0.860646, -0.227968], [0.280085, 0.672501, 0.047413], [-0.01182, 0.04294, 0.968881]],
  } as const;
  const clamp = (x: number) => Math.min(1, Math.max(0, x));
  function oklab([r, g, b]: RGB): RGB {
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
  }
  /** OKLab distance x100 between two linear-sRGB colours, optionally as seen with a colour-vision deficiency. */
  function deltaE(a: RGB, b: RGB, kind?: keyof typeof CVD): number {
    const see = (c: RGB): RGB => (kind ? (CVD[kind].map((row) => clamp(row[0] * c[0] + row[1] * c[1] + row[2] * c[2])) as RGB) : c);
    const [x, y] = [oklab(see(a)), oklab(see(b))];
    return 100 * Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]);
  }
  function separation(vars: Record<string, string>, tokens: string[], pairs: "all" | "adjacent") {
    const c = tokens.map((t) => parse(vars[t]!, vars));
    const list: Array<[number, number]> = [];
    for (let i = 0; i < c.length; i++) for (let j = i + 1; j < c.length; j++) if (pairs === "all" || j === i + 1) list.push([i, j]);
    return {
      cvd: Math.min(...list.flatMap(([i, j]) => [deltaE(c[i]!, c[j]!, "protan"), deltaE(c[i]!, c[j]!, "deutan")])),
      normal: Math.min(...list.map(([i, j]) => deltaE(c[i]!, c[j]!))),
    };
  }

  const CATEGORY = ["category-1", "category-2", "category-3", "category-4"];
  const CHART = ["chart-1", "chart-2", "chart-3", "chart-4", "chart-5"];
  for (const [mode, vars] of MODES) {
    test(`${mode}: category colours stay apart for every pair (cvd >= 6, normal >= 15)`, () => {
      const s = separation(vars, CATEGORY, "all");
      assert.ok(s.cvd >= 6, `cvd ${s.cvd.toFixed(2)}`);
      assert.ok(s.normal >= 15, `normal ${s.normal.toFixed(2)}`);
    });
    test(`${mode}: chart colours stay apart for adjacent series (cvd >= 8, normal >= 15)`, () => {
      const s = separation(vars, CHART, "adjacent");
      assert.ok(s.cvd >= 8, `cvd ${s.cvd.toFixed(2)}`);
      assert.ok(s.normal >= 15, `normal ${s.normal.toFixed(2)}`);
    });
  }
  test("the ops workspace theme's dark surface constants are the Graphite dark tokens", () => {
    const src = readFileSync(new URL("../../../../apps/ops/src/lib/workspace-theme.ts", import.meta.url), "utf8");
    const hex = (lin: RGB) =>
      "#" + lin.map((x) => Math.round(255 * (x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055)).toString(16).padStart(2, "0")).join("");
    for (const [constant, token] of [["DARK_BACKGROUND", "background"], ["DARK_CARD", "card"], ["DARK_FOREGROUND", "foreground"]] as const) {
      const m = src.match(new RegExp(`const ${constant} = "(#[0-9a-f]{6})"`));
      assert.ok(m, `${constant} not found in workspace-theme.ts`);
      const want = hex(parse(dark[token]!, dark));
      const off = [1, 3, 5].map((i) => Math.abs(parseInt(m[1]!.slice(i, i + 2), 16) - parseInt(want.slice(i, i + 2), 16)));
      assert.ok(Math.max(...off) <= 1, `${constant} ${m[1]} drifted from --${token} (${want})`);
    }
  });

  test("dark mode defines its own category colours", () => {
    const own = block(".dark");
    for (const t of [...CATEGORY, "category-foreground", "sidebar-active-foreground"]) assert.ok(own[t], `.dark is missing --${t}`);
  });

  // [foreground token, background token, minimum ratio]
  const TEXT: Array<[string, string, number]> = [
    ["foreground", "background", 4.5],
    ["card-foreground", "card", 4.5],
    ["popover-foreground", "popover", 4.5],
    ["muted-foreground", "background", 4.5],
    ["muted-foreground", "muted", 4.5],
    ["muted-foreground", "surface-inset", 4.5],
    ["foreground", "surface-inset", 4.5],
    ["primary-foreground", "primary", 4.5],
    ["secondary-foreground", "secondary", 4.5],
    ["accent-foreground", "accent", 4.5],
    ["category-foreground", "category-1", 4.5],
    ["category-foreground", "category-2", 4.5],
    ["category-foreground", "category-3", 4.5],
    ["category-foreground", "category-4", 4.5],
    ["sidebar-active-foreground", "sidebar-active", 4.5],
    ["success-foreground", "success-subtle", 4.5],
    ["warning-foreground", "warning-subtle", 4.5],
    ["info-foreground", "info-subtle", 4.5],
    ["danger-foreground", "danger-subtle", 4.5],
    ["accent-2-foreground", "accent-2-subtle", 4.5],
    ["success-foreground", "background", 4.5],
    ["warning-foreground", "background", 4.5],
    ["info-foreground", "background", 4.5],
    ["danger-foreground", "background", 4.5],
    ["sidebar-foreground", "sidebar", 4.5],
    ["sidebar-accent-foreground", "sidebar-accent", 4.5],
    // non-text: control borders (WCAG 1.4.11)
    ["input", "background", 3],
    ["input", "card", 3],
    // error text (`text-destructive`, 12px, so 4.5:1) on every surface it can sit on
    ...["background", "card", "popover", "muted", "secondary", "accent", "sidebar", "sidebar-accent", "sidebar-active"].map(
      (bg): [string, string, number] => ["destructive", bg, 4.5],
    ),
    // inside the inset well, and the ghost / link buttons (hover:bg-accent, text-primary, text-muted-foreground, text-destructive)
    ["destructive", "surface-inset", 4.5],
    ["muted-foreground", "card", 4.5],
    ["muted-foreground", "popover", 4.5],
    ["muted-foreground", "accent", 4.5],
    ["muted-foreground", "secondary", 4.5],
    ["foreground", "muted", 4.5],
    ["foreground", "accent", 4.5],
    ["primary", "background", 4.5],
    ["primary", "card", 4.5],
    // focus rings and the primary fill are non-text UI (WCAG 1.4.11)
    ["ring", "background", 3],
    ["ring", "card", 3],
    ["sidebar-ring", "sidebar", 3],
    ["primary", "background", 3],
    ["sidebar-primary-foreground", "sidebar-primary", 4.5],
  ];

  for (const [mode, vars] of MODES) {
    for (const [fg, bg, min] of TEXT) {
      test(`${mode}: ${fg} on ${bg} >= ${min}:1`, () => {
        const r = ratio(vars, fg, bg);
        assert.ok(r >= min, `${fg} on ${bg} is ${r.toFixed(3)}:1, needs ${min}:1`);
      });
    }
  }

  // The ghost button's dark hover is `dark:hover:bg-accent/50` over the page: destructive and foreground text must still read on it.
  for (const [mode, vars] of MODES) {
    for (const fg of ["destructive", "foreground", "muted-foreground"]) {
      test(`${mode}: ${fg} on a ghost button hover (accent at 50% over the page) >= 4.5:1`, () => {
        const back = parse(vars["background"]!, vars);
        const hover = parse(`oklch(${vars["accent"]!.match(/oklch\(([^)]*)\)/)![1]} / 50%)`, vars, back);
        const a = luminance(parse(vars[fg]!, vars));
        const b = luminance(hover);
        const r = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
        assert.ok(r >= 4.5, `${fg} on accent/50 is ${r.toFixed(3)}:1, needs 4.5:1`);
      });
    }
  }

  // A hovered row (sidebar-accent) and a selected row (sidebar-active) must not look the same, in the top-level and the sub-menu buttons.
  for (const [mode, vars] of MODES) {
    test(`${mode}: the selected sidebar row fill differs from the hover fill`, () => {
      assert.notEqual(vars["sidebar-active"], vars["sidebar-accent"]);
    });
  }

  // The destructive button has white text: `bg-destructive` in light, `dark:bg-destructive/60` over the page in dark.
  for (const [mode, vars] of MODES) {
    test(`${mode}: white text on the destructive button >= 4.5:1`, () => {
      const isDark = mode.includes("dark");
      const back = parse(vars["background"]!, vars);
      const fill = isDark ? parse(`oklch(${vars["destructive"]!.match(/oklch\(([^)]*)\)/)![1]} / 60%)`, vars, back) : parse(vars["destructive"]!, vars);
      const a = luminance([1, 1, 1]);
      const b = luminance(fill);
      const r = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      assert.ok(r >= 4.5, `white on destructive is ${r.toFixed(2)}:1, needs 4.5:1`);
    });
  }

  // Every `text-sidebar-foreground/N` in the shell must stay readable on the sidebar panel and the active/hover rows.
  const SIDEBAR_FILES = [
    "../components/sidebar.tsx",
    "../../../core/src/shell/sidebar-nav.tsx",
    "../../../core/src/shell/workspace-switcher.tsx",
  ];
  const alphas = new Set<number>();
  for (const f of SIDEBAR_FILES) {
    for (const m of readFileSync(new URL(f, import.meta.url), "utf8").matchAll(/text-sidebar-foreground\/(\d+)/g)) alphas.add(Number(m[1]));
  }

  for (const [mode, vars] of MODES) {
    for (const bg of ["sidebar", "sidebar-accent", "sidebar-active"]) {
      for (const n of [...alphas].sort()) {
        test(`${mode}: text-sidebar-foreground/${n} on ${bg} >= 4.5:1`, () => {
          if (!vars[bg]) return;
          const back = parse(vars[bg]!, vars);
          const fg = parse(`oklch(${vars["sidebar-foreground"]!.match(/oklch\(([^)]*)\)/)![1]} / ${n}%)`, vars, back);
          const a = luminance(fg);
          const b = luminance(back);
          const r = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
          assert.ok(r >= 4.5, `text-sidebar-foreground/${n} on ${bg} is ${r.toFixed(2)}:1, needs 4.5:1`);
        });
      }
    }
  }

  // Inactive tab labels are `text-foreground/N` on the tab list (muted) or the page.
  const tabAlphas = new Set<number>();
  for (const m of readFileSync(new URL("../components/tabs.tsx", import.meta.url), "utf8").matchAll(/(?<![\w:-])text-foreground\/(\d+)/g)) tabAlphas.add(Number(m[1]));
  for (const [mode, vars] of MODES) {
    for (const bg of ["muted", "background"]) {
      for (const n of [...tabAlphas].sort()) {
        test(`${mode}: tabs text-foreground/${n} on ${bg} >= 4.5:1`, () => {
          const back = parse(vars[bg]!, vars);
          const fg = parse(`oklch(${vars["foreground"]!.match(/oklch\(([^)]*)\)/)![1]} / ${n}%)`, vars, back);
          const a = luminance(fg);
          const b = luminance(back);
          const r = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
          assert.ok(r >= 4.5, `text-foreground/${n} on ${bg} is ${r.toFixed(2)}:1, needs 4.5:1`);
        });
      }
    }
  }

  test("density variables exist for compact and comfortable", () => {
    for (const k of ["control-h", "control-h-sm", "row-h", "cell-px", "page-pad", "sticky-offset", "surface-inset"]) {
      assert.ok(light[k], `--${k} missing from :root`);
    }
    assert.ok(css.includes('[data-density="comfortable"]'));
    assert.ok(css.includes("@media (pointer: coarse)"));
  });
});
