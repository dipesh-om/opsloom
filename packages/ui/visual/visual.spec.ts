import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import { DARK_PROJECTS, PROJECTS, VIOLET_PROJECTS, storyIdsFromIndex, storyUrl, type Theme } from "./stories.ts";

// Stories come from the built index.json, so a new story is covered automatically (and gets no baseline until `update-visual`).
const index = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "storybook-static", "index.json"), "utf8"));
const ids = storyIdsFromIndex(index);
const manifest: string[] = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "stories.manifest.json"), "utf8"));

// Drift guard (runs once): the committed manifest must equal the built Storybook's story ids; otherwise run `docker.sh update`.
test("stories.manifest.json matches the built index.json", ({}, info) => {
  test.skip(info.project.name !== PROJECTS[0].name, "checked once");
  expect(manifest).toEqual(ids);
});

/** Waits for a story to finish rendering (and its fonts and two frames), failing fast on a render error. */
async function settle(page: Page) {
  // StoryRender phases observed in the installed Storybook runtime: preparing > rendering > (playing) > completing > afterEach > finished,
  // or errored/aborted. "finished" = render and play function done ("completed" is only the manager UI's test status, never a render phase).
  // Fail fast with a clear error on errored/aborted instead of timing out.
  await page.waitForFunction(() => {
    const phase = (window as unknown as { __STORYBOOK_PREVIEW__?: { currentRender?: { phase?: string } } }).__STORYBOOK_PREVIEW__?.currentRender?.phase;
    if (phase === "errored" || phase === "aborted") throw new Error(`story render ${phase}`);
    return phase === "finished";
  }, undefined, { timeout: 20_000 });
  await expect(page.locator("body.sb-show-errordisplay")).toHaveCount(0);
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
}

for (const id of ids) {
  for (const theme of ["light", "dark"] as Theme[]) {
    test(`${id} (${theme})`, async ({ page }, info) => {
      test.skip(theme === "dark" && !DARK_PROJECTS.includes(info.project.name), "dark is captured at tablet only");
      await page.goto(storyUrl(id, theme));
      await settle(page);
      await expect(page).toHaveScreenshot(theme === "dark" ? `${id}--dark.png` : `${id}.png`, { fullPage: true });
    });
  }
  test(`${id} (violet)`, async ({ page }, info) => {
    test.skip(!VIOLET_PROJECTS.includes(info.project.name), "violet is captured at tablet only");
    await page.goto(storyUrl(id, "light", "compact", "violet"));
    await settle(page);
    await expect(page).toHaveScreenshot(`${id}--violet.png`, { fullPage: true });
  });
}
