import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

// On a coarse pointer every menu row is a touch target: at least 44 px (min-h-11), like Button (button.tsx).
describe("[builder-ui] menu items are 44 px on touch", () => {
  const cases: [string, string, string][] = [
    ["dropdown-menu.tsx", "dropdown-menu-item", "More actions"],
    ["dropdown-menu.tsx", "dropdown-menu-checkbox-item", "checkbox rows"],
    ["dropdown-menu.tsx", "dropdown-menu-radio-item", "radio rows"],
    ["select.tsx", "select-item", "Status filter"],
    ["command.tsx", "command-item", "comboboxes and pickers"],
    ["context-menu.tsx", "context-menu-item", "cell menu"],
    ["context-menu.tsx", "context-menu-checkbox-item", "checkbox rows"],
    ["context-menu.tsx", "context-menu-radio-item", "radio rows"],
  ];
  for (const [file, slot, what] of cases) {
    test(`${slot} (${what}) has pointer-coarse:min-h-11`, () => {
      const src = readFileSync(new URL(`./${file}`, import.meta.url), "utf8");
      const at = src.indexOf(`data-slot="${slot}"`);
      assert.ok(at > 0, `${slot} exists in ${file}`);
      const cls = src.slice(at, src.indexOf("{...props}", at));
      assert.match(cls, /pointer-coarse:min-h-11/);
    });
  }
});
