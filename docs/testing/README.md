# Testing

Every test carries one feature tag, every runner writes a result file into `.test-results/` (gitignored), and the test catalog
merges them so one page answers "what proves feature X". The full rules are in [platform-test-layers.md](platform-test-layers.md);
this page is the map.

## Layers and how to run each

| Layer | Where | Run | Needs |
| --- | --- | --- | --- |
| pgTAP | `db/tests/<suite>.test.sql` | `npm run test:db` (or `node scripts/db.mjs test [suite]`) | a Postgres 17 target, no Docker needed |
| Package and app unit | `packages/*/src/**/*.test.ts`, `apps/builder/src/**/*.test.ts` | `npm test` | nothing |
| Server unit | `apps/server/src/**/*.spec.ts` (Jest) | `npm -w @wb/server test` | nothing |
| Server integration and contract | `apps/server/test/integration/`, `apps/server/test/contract/` | `npm run test:int` | the database stack and Redis; some suites also need `npm run mocks` and a mail sink |
| End-to-end | `scripts/e2e/tests/<tag>/*.e2e.ts` (Playwright) | `npm run test:e2e`; the core tier alone: `npm run test:e2e:core` | the apps running |
| Script | `scripts/**/*.test.{mjs,ts}` (`node:test`) | `npm run test:scripts` | nothing |
| Storybook and visual | `packages/ui` | `npm run test:storybook`, `npm run test:visual` | Playwright browser; pixel baselines only inside the pinned image |
| Rules engine | `packages/logic` | `npm -w @wb/logic test`; mutation run `npm run test:rules:mutation` | nothing |
| Perf | `apps/server/test/perf/*.perf-spec.ts` | `WB_PERF=1 npm -w @wb/server run test:perf` | a large local database |

Setting up the stacks these need: [run-the-stack-locally.md](../guides/run-the-stack-locally.md).

## The catalog

`npm run catalog:check` scans for untagged tests (an error). `npm run catalog` merges the result files and writes
[`catalog/`](catalog/index.html), a page per feature tag. A test with no result is shown as not run, never as passed.
The catalog and `coverage.md` are generated and **not committed** (they are gitignored): a committed copy conflicted on every merge to main. `npm run catalog:build` writes both from the tests (no results, so every test shows as not run); the docs job and the `apps/docs` predev/prebuild run it, so a fresh clone builds the docs with no extra step. Run it yourself before `npm run docs:check` or when you want to read the pages locally. Never edit or commit these files; the hand-written files in this folder (this README, `platform-test-layers.md`, `workspace-tests.md`) are committed.

`npm run test:report` runs `npm test`, `test:int`, `test:db` and `test:e2e`, then the catalog (not storybook, visual, rules or perf).

## Where to go next

- [platform-test-layers.md](platform-test-layers.md): conventions, tags, commands, stacks, what to run before you push;
- [catalog/index.html](catalog/index.html): the generated catalog;
- [coverage.md](coverage.md): what the tests cover;
- [workspace-tests.md](workspace-tests.md): tests for a workspace's own configuration;
- [explain-1m.md](../operations/perf/explain-1m.md): query plans on one million rows, with the other perf reports next to it.
