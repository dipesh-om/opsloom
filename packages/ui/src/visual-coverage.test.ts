// Governance: the visual-regression spec must cover every story automatically (enumerated from the built
// storybook-static/index.json, never a hand-kept list) and the viewport matrix is exactly 375 / 1024 / 1440.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { DARK_PROJECTS, PROJECTS, VIOLET_PROJECTS, expectedBaselines, storyIdsFromIndex, storyUrl } from "../visual/stories.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "visual");

describe("[builder-ui] visual-regression coverage", () => {
  test("storyIdsFromIndex lists story entries, skips docs, sorted and unique", () => {
    const fixture = JSON.parse(readFileSync(join(ROOT, "fixtures", "index.fixture.json"), "utf8"));
    assert.deepEqual(storyIdsFromIndex(fixture), ["a-button--default", "a-button--stress", "b-badge--default"]);
  });

  test("storyIdsFromIndex rejects an index with no stories (a vacuous run must fail)", () => {
    assert.throws(() => storyIdsFromIndex({ v: 5, entries: {} }), /no stories/);
    assert.throws(() => storyIdsFromIndex({ entries: { x: { type: "docs", id: "x" } } }), /no stories/);
    assert.throws(() => storyIdsFromIndex({}), /entries/);
  });

  test("viewport matrix is exactly 375, 1024, 1440", () => {
    assert.deepEqual(PROJECTS.map((p) => p.viewport.width), [375, 1024, 1440]);
    assert.deepEqual(PROJECTS.map((p) => p.name), ["phone", "tablet", "desktop"]);
  });

  test("dark theme only at the tablet viewport", () => {
    assert.ok(PROJECTS.length > 0 && DARK_PROJECTS.length > 0, "PROJECTS and DARK_PROJECTS must be non-empty");
    assert.deepEqual(DARK_PROJECTS, ["tablet"]);
  });

  test("storyUrl passes theme and density globals", () => {
    assert.equal(storyUrl("a--b", "dark"), "/iframe.html?id=a--b&viewMode=story&globals=theme:dark;density:compact");
    assert.match(storyUrl("a--b", "light"), /globals=theme:light;density:compact$/);
  });

  test("the spec enumerates stories from index.json and does not hard-code ids", () => {
    const spec = readFileSync(join(ROOT, "visual.spec.ts"), "utf8");
    assert.match(spec, /storyIdsFromIndex/);
    assert.match(spec, /index\.json/);
    assert.doesNotMatch(spec, /--default|--stress/);
  });

  function pngsUnder(dir: string): string[] {
    const out: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) out.push(...pngsUnder(join(dir, entry.name)).map((f) => `${entry.name}/${f}`));
      else if (entry.name.endsWith(".png")) out.push(entry.name);
    }
    return out;
  }

  test("violet is captured at the tablet viewport only, in light", () => {
    assert.deepEqual(VIOLET_PROJECTS, ["tablet"]);
  });

  test("storyUrl adds the palette global only for violet", () => {
    assert.equal(storyUrl("a--b", "light"), "/iframe.html?id=a--b&viewMode=story&globals=theme:light;density:compact");
    assert.equal(storyUrl("a--b", "light", "compact", "violet"), "/iframe.html?id=a--b&viewMode=story&globals=theme:light;density:compact;palette:violet");
  });

  test("expectedBaselines: light at every project, dark and violet at tablet only", () => {
    assert.deepEqual(expectedBaselines(["a--b"]), ["desktop/a--b.png", "phone/a--b.png", "tablet/a--b--dark.png", "tablet/a--b--violet.png", "tablet/a--b.png"]);
  });

  test("committed baselines match stories.manifest.json exactly (no orphans, none missing)", () => {
    const manifest: string[] = JSON.parse(readFileSync(join(ROOT, "stories.manifest.json"), "utf8"));
    assert.ok(manifest.length > 0, "manifest must not be empty");
    assert.deepEqual(manifest, [...new Set(manifest)].sort(), "manifest must be sorted and unique");
    const dir = join(ROOT, "__screenshots__");
    assert.ok(existsSync(dir), "__screenshots__ missing");
    assert.deepEqual(pngsUnder(dir).sort(), expectedBaselines(manifest));
  });
});
