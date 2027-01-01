import { defineConfig } from "@playwright/test";
import { PREVIEW_PORT, PROJECTS } from "./stories.ts";

// Serves the BUILT Storybook (`npm run build-storybook -w @wb/ui` first). No DB, no secrets, no e2e stack.
export default defineConfig({
  testDir: ".",
  testMatch: ["visual.spec.ts", "dialog-geometry.spec.ts"],
  snapshotPathTemplate: "{testDir}/__screenshots__/{projectName}/{arg}{ext}",
  outputDir: "./test-results",
  reporter: [["list"], ["html", { outputFolder: "./report", open: "never" }]],
  fullyParallel: true,
  workers: process.env.CI ? 2 : 4,
  retries: 0,
  forbidOnly: !!process.env.CI,
  expect: {
    toHaveScreenshot: {
      // Absolute pixel budget, not a ratio: stories are small components on a mostly empty 1440x900 canvas, so a ratio
      // (0.1% = 1296px at desktop) would hide real regressions such as a text colour or size change. 20px absorbs
      // antialiasing noise; baselines are generated and compared in the pinned Playwright image, where reruns are bit-identical.
      maxDiffPixels: 20,
      // Per-pixel colour tolerance (Playwright's default is 0.2, which treats the old destructive red (231,0,11) and the
      // current one (214,0,0) as the same colour). 0.01 flags a pixel from a YIQ distance of 3.5 up; the two reds are 42.9
      // apart. Pinned by src/visual-threshold.test.ts.
      threshold: 0.01,
      animations: "disabled",
      caret: "hide",
    },
  },
  use: {
    baseURL: `http://127.0.0.1:${PREVIEW_PORT}`,
    colorScheme: "light",
    reducedMotion: "reduce",
    deviceScaleFactor: 1,
  },
  webServer: {
    command: `node visual/serve.mjs ${PREVIEW_PORT}`,
    url: `http://127.0.0.1:${PREVIEW_PORT}/index.json`,
    reuseExistingServer: !process.env.CI,
    timeout: 30_000,
    cwd: "..",
  },
  projects: PROJECTS.map((p) => ({ name: p.name, use: { viewport: { ...p.viewport } } })),
});
