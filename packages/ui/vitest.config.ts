import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { storybookTest } from "@storybook/addon-vitest/vitest-plugin";
import { playwright } from "@vitest/browser-playwright";

const dirname = path.dirname(fileURLToPath(import.meta.url));

// Runs every story as a test in headless Chromium (the same Playwright browser the e2e suite installs); a11y violations fail it.
export default defineConfig({
  plugins: [storybookTest({ configDir: path.join(dirname, ".storybook") })],
  // No test.include: the Storybook plugin derives the test files from `stories` in .storybook/main.ts and ignores (and warns on) any include,
  // so the node:test files (src/**/*.test.ts) cannot be collected. `vitest list` shows only *.stories.tsx files.
  test: {
    name: "storybook",
    browser: { enabled: true, headless: true, provider: playwright(), instances: [{ browser: "chromium" }] },
  },
});
