import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { contrastBetween } from "@wb/types";
import { darkBackgroundOf, darkPrimaryOf, mix, readableOn, themeCss, themeOf } from "./workspace-theme.ts";

const settings = (branding: unknown) => ({ branding });

describe("[ops-ui] workspace theme (UX-T1)", () => {
  it("no branding, or no theme fields, gives no css at all", () => {
    assert.equal(themeCss(themeOf(undefined)), "");
    assert.equal(themeCss(themeOf(settings({ displayName: "Acme" }))), "");
    assert.equal(themeCss(themeOf({})), "");
  });

  it("paints primary, text, page background, font and gradient from the allow-list", () => {
    const css = themeCss(
      themeOf(settings({ primaryColor: "#4318ff", textColor: "#1b254b", pageBackground: "#f4f7fe", font: "dm_sans", gradient: { from: "#868cff", to: "#4318ff" } })),
    );
    assert.match(css, /--primary:#4318ff/);
    assert.match(css, /--foreground:#1b254b/);
    assert.match(css, /--background:#f4f7fe/);
    assert.match(css, /--font-app-sans:var\(--font-dm-sans\)/);
    assert.match(css, /--brand-gradient:linear-gradient\(90deg,#868cff,#4318ff\)/);
    assert.match(css, /:root:not\(\.dark\)\{[^}]*--primary:#4318ff/, "light values are scoped away from dark");
    assert.match(css, /:root:root\{--font-app-sans[^}]*--brand-gradient/, "font and gradient apply in both modes");
  });

  it("the theme out-ranks the Violet blocks by selector, not by the order of the style tags", () => {
    const css = themeCss(themeOf(settings({ primaryColor: "#4318ff", font: "inter", gradient: { from: "#868cff", to: "#4318ff" } })));
    assert.ok(css.includes(":root.dark,:root.dark[data-palette]{"), "dark rule is (0,3,0) when a palette is set, above .dark[data-palette=violet] (0,2,0)");
    assert.ok(css.includes(":root:not(.dark){"), "light rule is (0,2,0), above [data-palette=violet] (0,1,0)");
    assert.ok(css.includes(":root:root{"), "font and gradient rule is (0,2,0)");
  });

  it("never themes status colours, radius, spacing, type scale or muted text", () => {
    const css = themeCss(themeOf(settings({ primaryColor: "#4318ff", textColor: "#1b254b", pageBackground: "#f4f7fe", font: "inter" })));
    for (const forbidden of ["--destructive", "--radius", "--spacing", "--text-", "--muted", "--card:", "--success", "--warning"]) {
      assert.ok(!css.includes(forbidden), forbidden);
    }
  });

  it("geist is an explicit choice: it selects Geist, and no font set adds nothing", () => {
    assert.match(themeCss(themeOf(settings({ font: "geist", primaryColor: "#4318ff" }))), /--font-app-sans:var\(--font-geist-sans\)/);
    assert.ok(!themeCss(themeOf(settings({ primaryColor: "#4318ff" }))).includes("--font-app-sans"));
  });

  it("a low contrast or malformed stored theme is ignored whole (client re-guard)", () => {
    assert.equal(themeCss(themeOf(settings({ textColor: "#999999" }))), "");
    assert.equal(themeCss(themeOf(settings({ pageBackground: "#9c98c4" }))), "");
    assert.equal(themeCss(themeOf(settings({ primaryColor: "red; } body { display:none" }))), "");
    assert.equal(themeCss(themeOf(settings({ font: "comic" }))), "");
    assert.equal(themeCss(themeOf(settings("nope"))), "");
  });

  it("a hostile value can never leave the declaration (only #rrggbb and enums are emitted)", () => {
    const css = themeCss(themeOf(settings({ gradient: { from: "#000000);}body{x:y", to: "#ffffff" } })));
    assert.equal(css, "");
  });

  it("primary text is white on the brand colour", () => {
    assert.match(themeCss(themeOf(settings({ primaryColor: "#4318ff" }))), /--primary-foreground:#ffffff/);
  });

  it("dark mode derives primary and page background, never the light text colour", () => {
    const css = themeCss(themeOf(settings({ primaryColor: "#4318ff", textColor: "#1b254b", pageBackground: "#f4f7fe" })));
    const dark = /:root\.dark,:root\.dark\[data-palette\]\{([^}]*)\}/.exec(css)?.[1] ?? "";
    assert.match(dark, /--background:#[0-9a-f]{6}/);
    assert.match(dark, /--primary:#[0-9a-f]{6}/);
    assert.ok(!dark.includes("--foreground"), "text stays the dark default");
    assert.ok(!dark.includes("#f4f7fe") && !dark.includes("#1b254b"));
  });

  it("a derived dark background keeps light text readable, for any allowed light background", () => {
    for (const hex of ["#ffffff", "#f4f7fe", "#eaeaea", "#cccccc", "#9c98c4"]) {
      const bg = darkBackgroundOf(hex);
      if (bg) {
        assert.ok(contrastBetween("#fafafa", bg) >= 4.5, hex);
        assert.ok(contrastBetween("#a1a1aa", bg) >= 4.5, hex);
      }
    }
    assert.equal(darkBackgroundOf(undefined), null);
  });

  it("a dark brand colour is lightened until it stands out from the dark page and its label reads", () => {
    for (const hex of ["#4318ff", "#1b254b", "#0b3d91", "#7a1f1f", "#005f5f"]) {
      const p = darkPrimaryOf(hex);
      assert.ok(p, hex);
      assert.ok(contrastBetween(p.color, "#111113") >= 3, `${hex} on the page`);
      assert.ok(contrastBetween(p.color, "#19191c") >= 3, `${hex} on a card`);
      assert.ok(contrastBetween(p.on, p.color) >= 4.5, `${hex} label`);
    }
    assert.equal(darkPrimaryOf(undefined), null);
  });

  it("a stored indigo-brand theme still yields a readable dark primary on both colours' dark surfaces", () => {
    const p = darkPrimaryOf("#4318ff");
    assert.ok(p, "a dark primary is derived");
    // Graphite dark page and card, then Violet dark page and card.
    for (const surface of ["#111113", "#19191c", "#131019", "#1b1826"]) assert.ok(contrastBetween(p.color, surface) >= 3, surface);
  });

  it("a mid-tone has no readable label, so it is lightened before use", () => {
    assert.equal(readableOn("#777777"), null);
    const p = darkPrimaryOf("#777777");
    assert.ok(p && contrastBetween(p.on, p.color) >= 4.5);
  });

  it("mix blends toward the target", () => {
    assert.equal(mix("#000000", "#ffffff", 0.5), "#808080");
    assert.equal(mix("#ff0000", "#ff0000", 0.3), "#ff0000");
  });

  it("dark css never carries a hostile value or an untouched token", () => {
    const css = themeCss(themeOf(settings({ primaryColor: "#4318ff", pageBackground: "#f4f7fe" })));
    for (const forbidden of ["--card:", "--muted", "--destructive", "--radius"]) assert.ok(!css.includes(forbidden), forbidden);
  });
});
