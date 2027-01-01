import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { describe, it } from "node:test"

// The component imports Radix and JSX, which this package's node test runner cannot load; read the source contract instead.
const src = readFileSync(new URL("./checkbox.tsx", import.meta.url), "utf8")
const root = src.slice(src.indexOf("<CheckboxPrimitive.Root"), src.indexOf("<span"))
const box = src.slice(src.indexOf("<span"), src.indexOf("<CheckboxPrimitive.Indicator"))
const rootClasses = (root.match(/cn\(\s*"([^"]+)"/)?.[1] ?? "").split(/\s+/)
const boxClasses = (box.match(/className="([^"]+)"/)?.[1] ?? "").split(/\s+/)

describe("[builder-ui] checkbox hit area contract", () => {
  it("makes the role=checkbox root itself a 24px target (WCAG 2.5.8) without growing the row", () => {
    assert.ok(rootClasses.includes("size-6"), "root is size-6 (24px)") // the audit measures this element's own rect
    assert.ok(rootClasses.includes("-m-1"), "a -4px margin keeps the layout footprint at 16px")
    assert.ok(!rootClasses.some((c) => /^size-[0-5](\.5)?$/.test(c)), "no smaller size on the root")
    // an extra margin (m-0, mx-0, my-0, mt-*...) would cancel the -4px and grow every row by 8px
    assert.deepEqual(rootClasses.filter((c) => /^-?(m|mx|my|mt|mb|ml|mr|ms|me)-/.test(c)), ["-m-1"], "-m-1 is the only margin on the root")
  })
  it("draws the visible 16px box inside the root, styled from the root's state", () => {
    assert.ok(boxClasses.includes("size-4"), "visual box stays size-4 (16px)")
    for (const c of ["border", "border-input", "rounded-sm", "shadow-xs", "pointer-events-none"]) assert.ok(boxClasses.includes(c), c)
    for (const c of [
      "group-focus-visible/checkbox:ring-[3px]",
      "group-focus-visible/checkbox:border-ring",
      "group-data-[state=checked]/checkbox:bg-primary",
      "group-data-[state=checked]/checkbox:border-primary",
      "group-aria-invalid/checkbox:border-destructive",
    ]) assert.ok(boxClasses.includes(c), c)
    assert.ok(rootClasses.includes("group/checkbox"))
    // the focus ring must stay visible: a colour on the ring, none of the ones that hide it
    assert.ok(boxClasses.includes("group-focus-visible/checkbox:ring-ring"), "focus ring colour")
    assert.ok(!boxClasses.some((c) => /ring-(0|transparent|offset-0)\b|ring-\w*\/0$|opacity-0|invisible|hidden/.test(c)), "nothing hides the box or its ring")
    // The visual (border, fill) must not sit on the 24px root, or the box would render at 24px.
    assert.ok(!rootClasses.some((c) => /^(border|bg-|shadow-|data-\[state=checked\]:bg-)/.test(c)), "no box visuals on the root")
    assert.match(src, /<CheckIcon className="size-3\.5" \/>/)
  })
  it("keeps the public contract: props, className and state on the Radix root", () => {
    assert.match(root, /data-slot="checkbox"/)
    assert.match(root, /\{\.\.\.props\}/) // checked, disabled, id (label htmlFor), aria-*, data-testid, ref reach the root
    assert.match(root, /cn\(\s*"[^"]+",\s*className\s*\)/) // caller className merges onto the root
    for (const c of ["peer", "disabled:opacity-50", "disabled:cursor-not-allowed", "outline-none"]) assert.ok(rootClasses.includes(c), c)
    assert.doesNotMatch(box, /\{\.\.\.props\}|className=\{/)
  })
})
