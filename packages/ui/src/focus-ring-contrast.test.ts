import assert from "node:assert/strict"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { describe, it } from "node:test"

// UI-RING-CONTRAST: the focus ring is a non-text indicator and must be >= 3:1 (WCAG 2.2, 1.4.11) against the page, a card and a muted surface, in every theme.
// ring-ring/50 measured 1.6:1 (light) and 2.3:1 (violet dark), so the ring is drawn opaque and its colour is checked here from the tokens.
const css = readFileSync(new URL("./styles/globals.css", import.meta.url), "utf8")
const repo = new URL("../../../", import.meta.url).pathname

function block(selector: string): string {
  const start = css.indexOf(`\n${selector} {`)
  assert.ok(start >= 0, `${selector} block`)
  return css.slice(start, css.indexOf("\n}", start))
}
function token(b: string, name: string): [number, number, number] {
  const m = b.match(new RegExp(`--${name}:\\s*oklch\\(([\\d.]+) ([\\d.]+) ([\\d.]+)\\)`))
  assert.ok(m, `--${name} is an opaque oklch colour`)
  return [Number(m[1]), Number(m[2]), Number(m[3])]
}
function linear([L, C, h]: [number, number, number]): number[] {
  const a = C * Math.cos((h * Math.PI) / 180), b = C * Math.sin((h * Math.PI) / 180)
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3, m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3, s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3
  return [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s]
}
const lum = (c: number[]) => { const [r, g, b] = c.map((x) => Math.min(1, Math.max(0, x))); return 0.2126 * r + 0.7152 * g + 0.0722 * b }
const contrast = (a: number[], b: number[]) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05) }

describe("[builder-ui] focus ring contrast", () => {
  const themes: [string, string][] = [
    ["light", ":root"], ["dark", ".dark"], ["violet light", '[data-palette="violet"]'], ["violet dark", '.dark[data-palette="violet"]'],
  ]
  for (const [name, selector] of themes) {
    it(`the ring is at least 3:1 on the page, a card and a muted surface in ${name}`, () => {
      const b = block(selector)
      const ring = linear(token(b, "ring"))
      for (const surface of ["background", "card", "muted"]) {
        const c = contrast(ring, linear(token(b, surface)))
        assert.ok(c >= 3, `${name}: --ring on --${surface} is ${c.toFixed(2)}:1, under 3:1`)
      }
    })
  }

  it("no source draws the ring with an opacity (ring-ring/NN, outline-ring/NN): the faded ring is under 3:1", () => {
    const hits: string[] = []
    const walk = (dir: string) => {
      for (const f of readdirSync(dir)) {
        if (["node_modules", "storybook-static", ".next", "dist"].includes(f)) continue
        const p = join(dir, f)
        if (statSync(p).isDirectory()) walk(p)
        else if (/\.(tsx|css)$/.test(f) && /(ring|outline)-ring\/\d+/.test(readFileSync(p, "utf8"))) hits.push(p.replace(repo, ""))
      }
    }
    for (const d of ["packages/ui/src", "packages/core/src", "apps/builder/src", "apps/ops/src"]) walk(join(repo, d))
    assert.deepEqual(hits, [])
  })
})
