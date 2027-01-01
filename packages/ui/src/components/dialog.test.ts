import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { describe, it } from "node:test"

// The component imports Radix and JSX, which this package's node test runner cannot load; read the source contract instead.
const src = readFileSync(new URL("./dialog.tsx", import.meta.url), "utf8")

describe("[builder-ui] dialog size contract", () => {
  it("maps sm/md/lg/xl to 384/512/672/896 from sm up (so callers' sm:max-w-* overrides still win)", () => {
    assert.match(src, /sm: "sm:max-w-sm"/) // 384
    assert.match(src, /md: "sm:max-w-lg"/) // 512
    assert.match(src, /lg: "sm:max-w-2xl"/) // 672
    assert.match(src, /xl: "sm:max-w-\[min\(56rem,calc\(100%-2rem\)\)\]"/) // 896
  })
  it("is a full-width bottom sheet below 768 and offers a scrolling body", () => {
    assert.match(src, /max-md:bottom-0/)
    assert.match(src, /max-md:inset-x-0/)
    assert.match(src, /max-md:max-w-none!/)
    assert.match(src, /data-slot="dialog-body"/)
    assert.match(src, /has-\[\[data-slot=dialog-body\]\]:overflow-hidden/)
  })
  it("draws the Close button as a 32 px box (44 on a touch screen) around its 16 px icon, not as a bare 16 px icon", () => {
    const close = src.slice(src.indexOf("showCloseButton && ("), src.indexOf("</DialogPrimitive.Close>"))
    assert.match(close, /\bsize-8\b/)
    assert.match(close, /pointer-coarse:size-11/)
    assert.match(close, /items-center justify-center/)
    assert.match(close, /top-2 right-2/) // the box is centred where the 16 px icon used to sit (16 px in, plus half the icon)
  })

  it("keeps its focus ring inside the clip box on touch: a 3 px ring needs at least 3 px between the box and the edge (top-1 right-1 = 4 px), with no ring offset", () => {
    const close = src.slice(src.indexOf("showCloseButton && ("), src.indexOf("</DialogPrimitive.Close>"))
    const ring = Number(close.match(/focus-visible:ring-\[(\d+)px\]/)?.[1])
    const inset = (side: string) => Number(close.match(new RegExp(`pointer-coarse:${side}-(\\d+(?:\\.\\d+)?)`))?.[1]) * 4
    assert.ok(ring >= 2, "a visible ring")
    assert.ok(inset("top") >= ring && inset("right") >= ring, `touch inset ${inset("top")}/${inset("right")} px must hold a ${ring} px ring`)
    assert.doesNotMatch(close, /ring-offset/)
    assert.match(close, /focus-visible:ring-ring(?![\w\/-])/) // the opaque ring: ring-ring/50 would slip through a plain match
  })
  it("shows a light hover background and nothing at rest (Radix's Close has no data-state, so no data-[state=open] classes)", () => {
    const close = src.slice(src.indexOf("showCloseButton && ("), src.indexOf("</DialogPrimitive.Close>"))
    assert.match(close, /\bhover:bg-accent\b/)
    assert.doesNotMatch(close, /(?<!hover:)\bbg-accent\b|(?<!hover:)\bbg-secondary\b/)
    assert.doesNotMatch(close, /data-\[state=open\]/)
  })
  it("clears the 44 px Close box (4 px in) on the TITLE, not the header: a wide non-wrapping line in the header must not widen the grid column", () => {
    const header = src.match(/data-slot="dialog-header"\s*className=\{cn\("([^"]*)"/)?.[1] ?? ""
    const title = src.match(/data-slot="dialog-title"\s*className=\{cn\("([^"]*)"/)?.[1] ?? ""
    assert.match(header, /text-center sm:text-left/)
    assert.doesNotMatch(header, /pointer-coarse:p[xr]?-/) // padding here adds to the header's min-content width and overflows a dialog whose description does not wrap
    // 24 px dialog padding + 28 px margin = 52 px from the edge: past the box's left edge at 48 px; both sides on the centred phone title so it stays centred
    assert.match(title, /max-sm:pointer-coarse:mx-7\b/)
    assert.doesNotMatch(title, /(?<![\w:-])pointer-coarse:mr-/) // a right-only margin would push the centred title off the dialog's centre
    assert.match(title, /sm:pointer-coarse:mr-7\b/) // left-aligned from sm up
  })
  it("keeps a wrapped title readable: lines 20 px apart, while a one-line title keeps its 16 px box (leading-none put wrapped lines flush)", () => {
    const title = src.match(/data-slot="dialog-title"\s*className=\{cn\("([^"]*)"/)?.[1] ?? ""
    assert.doesNotMatch(title, /(?<![\w:-])leading-none\b/)
    assert.match(title, /(?<![\w:-])leading-5\b/)
    assert.match(title, /(?<![\w:-])-my-0\.5\b/) // 2 px off each end: a one-line title is 20 - 4 = 16 px tall as before, so no dialog moves
  })
  it("breaks a title with no spaces instead of running it under the Close box (wrap anywhere, and let the box shrink)", () => {
    const title = src.match(/data-slot="dialog-title"\s*className=\{cn\("([^"]*)"/)?.[1] ?? ""
    assert.match(title, /\[overflow-wrap:anywhere\]/)
    assert.match(title, /(?<![\w:-])min-w-0\b/)
  })
  it("clears the 32 px Close box with a MOUSE too: the title's right margin is at least the box's reach past the 24 px padding", () => {
    const title = src.match(/data-slot="dialog-title"\s*className=\{cn\("([^"]*)"/)?.[1] ?? ""
    // the mouse box sits 8 px in and is 32 px wide: its left edge is 40 px from the dialog edge; 24 px padding + 20 px margin = 44 px (4 px of air)
    const px = (re: RegExp) => Number(title.match(re)?.[1]) * 4
    assert.ok(24 + px(/(?<![\w:-])sm:mr-(\d+)\b/) >= 40 + 4, "sm and up: a right margin on the left-aligned title")
    assert.ok(24 + px(/(?<![\w:-])max-sm:mx-(\d+)\b/) >= 40 + 4, "below sm: both sides, so the centred title stays centred")
  })
})
