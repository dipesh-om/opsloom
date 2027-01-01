# Storybook (@wb/ui)

The catalogue and the a11y gate for the design system (DESIGN.md §5). Stories sit next to the components (`*.stories.tsx`);
shared stress fixtures are in `src/stories/`.

## Run it
| What | Command (repo root) |
|---|---|
| Browse stories (port 6006) | `npm run storybook` |
| Build the static site | `heavy-run build -- npm run build-storybook` |
| Run every story as a test, axe included | `npm run test:storybook` (headless Chromium via `@storybook/addon-vitest`) |
| Screenshot comparison at 375/1024/1440 | see `visual/README.md` |

The toolbar has Theme, Density and Direction (LTR/RTL) globals. RTL is a manual check for now: there are no RTL stories or
baselines yet (follow-up).

## What fails
- `parameters.a11y.test = "error"` (`.storybook/preview.tsx`): an axe violation fails the story under `test:storybook`. No rule is
  disabled; fix the component or, if a rule is a genuine false positive, scope the exception to the one story with a comment.
- Every covered primitive needs a Default and a Stress story (80 unbroken characters, 140% pseudo-locale label, 12 toolbar items,
  30 columns). The Stress story must assert layout in `play` (no overflow, no overlap) unless it is listed in `PLAY_EXEMPT` with a
  reason (`src/stories-coverage.test.ts`, part of `npm test -w @wb/ui`).

## Where it runs
`test:storybook` is NOT part of root `npm test`, `turbo run test` or the `@wb/ui` `test` script, and no CI job calls it yet. Run it
by hand before a UI PR, and in the verify pass. The CI workflow (`ui-quality.yml`: storybook + visual jobs) is in the page-audit
branch (PR C), still parked. Until it lands the a11y gate protects only what someone runs.
