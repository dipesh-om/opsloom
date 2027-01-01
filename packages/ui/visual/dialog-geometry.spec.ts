import { expect, test } from "@playwright/test";
import { storyUrl } from "./stories.ts";

// UI-DIALOG-STRESS-TABLET-CLIPS: the Dialog stress story (80-character unbroken description, 140% labels) must wrap INSIDE the dialog box at every width.
// It measures boxes, not pixels, so it needs no baseline: the title stays clear of the Close X, and nothing runs past the dialog edge or scrolls sideways.
for (const width of [390, 768, 1024]) {
  test(`Dialog stress: title, description and both buttons stay inside the dialog at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(storyUrl("components-dialog--stress", "light"));
    const dialog = page.locator("[data-slot=dialog-content]");
    await expect(dialog).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    await dialog.evaluate(async (el) => { // let the open animation finish: a box read mid-zoom is scaled
      await new Promise((r) => requestAnimationFrame(() => r(null)));
      for (let a = el.getAnimations({ subtree: true }); a.length; a = el.getAnimations({ subtree: true })) await Promise.all(a.map((x) => x.finished.catch(() => undefined)));
    });
    const box = (await dialog.boundingBox())!;
    const inside = async (name: string, loc: ReturnType<typeof page.locator>) => {
      const b = (await loc.boundingBox())!;
      expect(b.x, `${name} starts inside the dialog at ${width}`).toBeGreaterThanOrEqual(box.x - 0.5);
      expect(b.x + b.width, `${name} ends inside the dialog (${box.x + box.width}) at ${width}`).toBeLessThanOrEqual(box.x + box.width + 0.5);
      return b;
    };
    const title = await inside("the title", page.locator("[data-slot=dialog-title]"));
    await inside("the description", page.locator("[data-slot=dialog-description]"));
    const buttons = dialog.locator("[data-slot=dialog-footer] button");
    await expect(buttons).toHaveCount(2);
    for (let i = 0; i < 2; i++) await inside(`button ${i + 1}`, buttons.nth(i));
    const close = (await page.locator("[data-slot=dialog-close]").boundingBox())!;
    expect(title.x + title.width, `the title stops before the Close X at ${width}`).toBeLessThanOrEqual(close.x + 0.5);
    const over = await dialog.evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(over, `the dialog does not scroll sideways at ${width}`).toBeLessThanOrEqual(0);
  });
}

// UI-DIALOG-PHONE-SHEET-WIDTH-375: below md the dialog is a bottom sheet (inset-x-0, full width). The stress story used to pin it to 343 px, so at 375 it stopped 32 px short of the
// right edge and looked off-centre. The sheet must run from the left edge to the right edge of the viewport.
for (const width of [375, 390]) {
  test(`Dialog stress: the phone sheet spans the whole viewport at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(storyUrl("components-dialog--stress", "light"));
    const dialog = page.locator("[data-slot=dialog-content]");
    await expect(dialog).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    await dialog.evaluate(async (el) => {
      await new Promise((r) => requestAnimationFrame(() => r(null)));
      for (let a = el.getAnimations({ subtree: true }); a.length; a = el.getAnimations({ subtree: true })) await Promise.all(a.map((x) => x.finished.catch(() => undefined)));
    });
    const box = (await dialog.boundingBox())!;
    expect(box.x, `the sheet starts at the left edge at ${width}`).toBeCloseTo(0, 0);
    expect(box.x + box.width, `the sheet ends at the right edge at ${width}`).toBeCloseTo(width, 0);
  });
}
