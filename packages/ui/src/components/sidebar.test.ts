import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { describe, it } from "node:test"

// The component imports Radix and JSX, which this package's node test runner cannot load; read the source contract instead.
const src = readFileSync(new URL("./sidebar.tsx", import.meta.url), "utf8")
const fn = (name: string) => {
  const start = src.indexOf(`function ${name}(`)
  assert.ok(start >= 0, `${name} not found`)
  return src.slice(start, src.indexOf("\n}\n", start))
}

const SELECTED = ["data-[active=true]:bg-sidebar-active", "data-[active=true]:font-medium", "data-[active=true]:text-sidebar-active-foreground"]
const OLD_TINT = ["data-[active=true]:bg-sidebar-accent", "data-[active=true]:text-sidebar-accent-foreground"]

describe("[builder-ui] sidebar selected row", () => {
  it("the sub-menu button has the same selected style as the top-level button, and not the old tint", () => {
    const sub = fn("SidebarMenuSubButton")
    assert.match(sub, /data-active=\{isActive\}/)
    for (const c of SELECTED) assert.ok(sub.includes(c), `sub-button is missing ${c}`)
    for (const c of OLD_TINT) assert.ok(!sub.includes(c), `sub-button still has ${c}`)
    const top = src.slice(src.indexOf("const sidebarMenuButtonVariants"), src.indexOf("function SidebarMenuButton("))
    for (const c of SELECTED) assert.ok(top.includes(c), `top-level button is missing ${c}`)
  })

  it("a hovered sub-item (sidebar-accent) and a selected one (sidebar-active) use different fills", () => {
    const sub = fn("SidebarMenuSubButton")
    assert.ok(sub.includes("hover:bg-sidebar-accent"))
    assert.ok(sub.includes("data-[active=true]:bg-sidebar-active"))
  })

  it("the action and badge of a selected row follow the selected text colour", () => {
    assert.ok(src.includes("peer-data-[active=true]/menu-button:text-sidebar-active-foreground"))
    assert.ok(!src.includes("peer-data-[active=true]/menu-button:text-sidebar-accent-foreground"))
  })
})
