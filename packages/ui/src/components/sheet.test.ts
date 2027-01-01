import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { describe, it } from "node:test"

// The component imports Radix and JSX, which this package's node test runner cannot load; read the source contract instead.
const src = readFileSync(new URL("./sheet.tsx", import.meta.url), "utf8")

describe("[builder-ui] sheet close button", () => {
  it("is a 32 px box (44 on a touch screen) around its 16 px icon, like the dialog's", () => {
    const close = src.slice(src.indexOf("showCloseButton && ("), src.indexOf("</SheetPrimitive.Close>"))
    assert.match(close, /\bsize-8\b/)
    assert.match(close, /pointer-coarse:size-11/)
    assert.match(close, /items-center justify-center/)
    assert.match(close, /top-2 right-2/)
  })

  it("keeps its focus ring inside the clip box on touch: a 3 px ring needs at least 3 px between the box and the edge (top-1 right-1 = 4 px), with no ring offset", () => {
    const close = src.slice(src.indexOf("showCloseButton && ("), src.indexOf("</SheetPrimitive.Close>"))
    const ring = Number(close.match(/focus-visible:ring-\[(\d+)px\]/)?.[1])
    const inset = (side: string) => Number(close.match(new RegExp(`pointer-coarse:${side}-(\\d+(?:\\.\\d+)?)`))?.[1]) * 4
    assert.ok(ring >= 2, "a visible ring")
    assert.ok(inset("top") >= ring && inset("right") >= ring, `touch inset ${inset("top")}/${inset("right")} px must hold a ${ring} px ring`)
    assert.doesNotMatch(close, /ring-offset/)
    assert.match(close, /focus-visible:ring-ring(?![\w\/-])/) // the opaque ring: ring-ring/50 would slip through a plain match
  })
  it("shows a light hover background and nothing at rest (Radix's Close has no data-state, so no data-[state=open] classes)", () => {
    const close = src.slice(src.indexOf("showCloseButton && ("), src.indexOf("</SheetPrimitive.Close>"))
    assert.match(close, /\bhover:bg-accent\b/)
    assert.doesNotMatch(close, /(?<!hover:)\bbg-accent\b|(?<!hover:)\bbg-secondary\b/)
    assert.doesNotMatch(close, /data-\[state=open\]/)
  })
  it("clears the 44 px Close box (4 px in) on the TITLE's right margin, not the header's padding: at least 48 px from the edge", () => {
    const header = src.match(/data-slot="sheet-header"\s*className=\{cn\("([^"]*)"/)?.[1] ?? ""
    const title = src.match(/data-slot="sheet-title"\s*className=\{cn\("([^"]*)"/)?.[1] ?? ""
    assert.doesNotMatch(header, /pointer-coarse:/) // header padding widens the column for a non-wrapping line
    const margin = Number(title.match(/pointer-coarse:mr-(\d+)\b/)?.[1]) * 4
    assert.ok(16 + margin >= 48, `16 px header padding + ${margin} px must clear the box (44 + 4)`)
  })
  it("breaks a title with no spaces instead of running it under the Close box (wrap anywhere, and let the box shrink)", () => {
    const title = src.match(/data-slot="sheet-title"\s*className=\{cn\("([^"]*)"/)?.[1] ?? ""
    assert.match(title, /\[overflow-wrap:anywhere\]/)
    assert.match(title, /(?<![\w:-])min-w-0\b/)
  })
  it("clears the 32 px Close box with a MOUSE too: 16 px padding + the title's base right margin reaches past the box's left edge (40 px) with 4 px of air", () => {
    const title = src.match(/data-slot="sheet-title"\s*className=\{cn\("([^"]*)"/)?.[1] ?? ""
    const margin = Number(title.match(/(?<![\w:-])mr-(\d+)\b/)?.[1]) * 4
    assert.ok(16 + margin >= 40 + 4, `16 px padding + ${margin} px must clear the 32 px box`)
  })
})
