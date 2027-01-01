import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { describe, it } from "node:test"

// The block imports Next and JSX, which this package's node runner cannot load; read the source contract instead.
const src = readFileSync(new URL("./page-header.tsx", import.meta.url), "utf8")
const css = readFileSync(new URL("../styles/globals.css", import.meta.url), "utf8")

describe("[builder-ui] page header height", () => {
  it("takes its height from the sticky-offset variable, not a literal", () => {
    assert.match(src, /\bh-sticky\b/)
    assert.doesNotMatch(src, /\bh-12\b/)
  })
  it("the variable is 3rem and exposed as the sticky spacing", () => {
    assert.match(css, /--sticky-offset:\s*3rem/)
    assert.match(css, /--spacing-sticky:\s*var\(--sticky-offset\)/)
  })
})
