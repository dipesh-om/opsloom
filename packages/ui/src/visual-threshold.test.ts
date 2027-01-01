import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

// Playwright (pixelmatch) calls two pixels different when their YIQ distance exceeds 35215 * threshold^2.
const yiq = ([r, g, b]: number[]) => [0.29889531 * r + 0.58662247 * g + 0.11448223 * b, 0.59597799 * r - 0.2741761 * g - 0.32180189 * b, 0.21147017 * r - 0.52261711 * g + 0.31114694 * b] as const;
const distance = (a: number[], b: number[]) => {
  const [y1, i1, q1] = yiq(a);
  const [y2, i2, q2] = yiq(b);
  return 0.5053 * (y1 - y2) ** 2 + 0.299 * (i1 - i2) ** 2 + 0.1957 * (q1 - q2) ** 2;
};

describe("[builder-ui] visual comparison tolerance", () => {
  const config = readFileSync(new URL("../visual/playwright.config.ts", import.meta.url), "utf8");
  const threshold = Number(/\bthreshold:\s*([\d.]+)/.exec(config)?.[1]);

  test("a per-pixel threshold is set, below Playwright's default of 0.2", () => {
    assert.ok(threshold > 0 && threshold < 0.2, `threshold ${threshold}`);
  });

  test("the old destructive red against the current one is a difference, not a match", () => {
    const d = distance([231, 0, 11], [214, 0, 0]);
    assert.ok(d > 35215 * threshold ** 2, `distance ${d.toFixed(1)} is not above the tolerance ${(35215 * threshold ** 2).toFixed(1)}`);
    assert.ok(d < 35215 * 0.2 ** 2, "and the default tolerance (0.2) would have hidden it");
  });
});
