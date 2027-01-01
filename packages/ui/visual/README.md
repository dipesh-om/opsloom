# Visual regression (Storybook screenshots)

Playwright `toHaveScreenshot` against the BUILT Storybook. No DB, no secrets, no e2e stack.

- Stories are enumerated from `storybook-static/index.json` (`stories.ts`), so a new story is covered automatically.
- Matrix: light theme at phone 375x812, tablet 1024x768, desktop 1440x900; dark theme at tablet only. Density is `compact`.
  Theme and density are passed as Storybook globals (`&globals=theme:dark;density:compact`, see `.storybook/preview.tsx`).
- Each shot waits for the story render + play function to finish (`__STORYBOOK_PREVIEW__.currentRender.phase === "finished"`; `errored`/`aborted` fail immediately), fonts, and two animation frames; animations are disabled.
- Baselines: `visual/__screenshots__/<project>/<story-id>.png` (`<story-id>--dark.png` for dark).
- `stories.manifest.json` lists the committed story ids; `npm test -w @wb/ui` fails if `__screenshots__` has any PNG the manifest does not expect (or lacks one), and the Playwright run fails if the manifest drifts from the built `index.json`. `docker.sh update` prunes `__screenshots__` and rewrites the manifest.
- Tolerance: `maxDiffPixels: 20` (absolute, not a ratio: components sit on a mostly empty canvas, a ratio would hide real text/colour changes).

## Commands (from the repo root)

```bash
npm run build-storybook                  # required first; visual tests read storybook-static/
packages/ui/visual/docker.sh test        # compare (pinned Playwright image) <- use this, and in CI
packages/ui/visual/docker.sh update      # regenerate baselines (same image)
npm run test:visual / update:visual      # same, but with the host's chromium (NOT for committing baselines)
```

## Determinism: regenerate baselines only in the pinned image

Fonts and rasterisation differ across machines, so baselines are generated and compared inside
`mcr.microsoft.com/playwright:v<@playwright/test version>-noble` (`docker.sh` derives the version from node_modules,
so bumping Playwright means regenerating baselines in the new image). Never commit baselines produced natively.
Review baseline diffs in the PR like any other change; a new story fails until its baseline is added with `update`.
On failure, `visual/report/` (HTML) and `visual/test-results/` hold expected/actual/diff images (both gitignored).

If CI flakes on antialiasing, loosen `maxDiffPixels` in `playwright.config.ts` in proportion to canvas area (20px at 375x812 is roughly 40px at 1024x768 and 85px at 1440x900),
rather than switching to a ratio. `retries` is deliberately 0: baselines are bit-identical in the pinned image, so a retry would only mask real diffs.

## Pinning the image by digest

`visual/IMAGE` holds `mcr.microsoft.com/playwright:v<version>-noble@sha256:<digest>`; `docker.sh` uses it when its version matches the installed
`@playwright/test` and otherwise refuses to run (exit 1, "visual/IMAGE does not match Playwright <version>"): there is no fallback to the floating tag, so re-pin it as below. It always runs with `--platform linux/amd64`. To bump Playwright:
1. update `@playwright/test`; 2. `docker pull --platform linux/amd64 mcr.microsoft.com/playwright:v<new>-noble`;
3. `docker image inspect mcr.microsoft.com/playwright:v<new>-noble --format '{{index .RepoDigests 0}}'` and write `<name>:v<new>-noble@<digest>` into `visual/IMAGE`
   (the RepoDigest prints `name@sha256:...`; insert the `:v<new>-noble` tag before the `@`); 4. `docker.sh update`, review the baseline diff.
