# Workspace tests with @wb/test-kit

`@wb/test-kit` (`packages/test-kit`) gives a workspace package its own browser and API tests. Each run creates a throwaway workspace (`wbtest-<time>-<id>`) from your package, signs in one test user per role, loads your fixture rows, runs the tests, and deletes the workspace. It never touches a workspace it did not create, and it refuses a production server.

## The 10-minute example (Sample Ops)

You need a stack you own (a local one; never the shared ports), the CLI built, and a seed owner account that is allowed to create workspaces.

1. Start the stack and the ops app, and note their URLs. The stack must have **no mail**: start it without `--with mail` (for example `node scripts/stack.mjs reset <name> <port base> --tier t1 --with mocks`; `scripts/ui-audit/ci.sh` starts one with mail, so do not use it as is). With mail the server requires email verification and the test users cannot sign in (403). Run `npm ci` first: the CLI the kit runs needs every workspace link (`@wb/docs-review`) in `node_modules`.
2. Export the settings (values below are examples):

   ```sh
   export WB_TEST_PKG_DIR="$PWD/examples/sample-ops"
   export WB_TEST_ENV=local                       # environments/local.yaml names the server
   export WB_SERVER_LOCAL=http://127.0.0.1:<server port>
   export WB_TEST_OPS_URL=http://127.0.0.1:<ops port>
   export WB_TEST_RUNNER_EMAIL=<seed owner email>
   export WB_TEST_RUNNER_PASSWORD=<seed owner password>   # read at call time, never written to a file
   ```
`WB_SERVER_LOCAL` is required: without it the kit uses the port written in `environments/local.yaml`, which is a shared one.

3. Run `npm run test:e2e:sample-ops`. To only list the journeys (no stack needed), run `npm run test:e2e:sample-ops -- --list --reporter=list`; without `--reporter=list` the kit's reporters print only a count.

The journeys are in `examples/sample-ops/e2e/journeys/`: `work-order.e2e.ts` assigns, starts, completes and invoices `WO-0001` as four different roles, and `inspection-photos.e2e.ts` covers inspection photos. Results are under `.test-results/kit/`: `junit.xml`, `summary.md`, `summary.json`, and (only on failure, or on request) `screens/`.

## Settings

| variable | meaning |
| --- | --- |
| `WB_TEST_PKG_DIR` | absolute path of the package (the folder with `wb.yaml`) |
| `WB_TEST_ENV` | environment name, default `dev`; its `server` comes from `environments/<env>.yaml` or `WB_SERVER_<ENV>` |
| `WB_TEST_OPS_URL` | the ops app of the same stack |
| `WB_TEST_RUNNER_EMAIL`, `WB_TEST_RUNNER_PASSWORD` | the seed owner who creates and deletes the run's workspace |
| `WB_TEST_ALLOWED_HOSTS` | extra non-loopback hosts the kit may call (comma separated); everything else must be loopback |
| `WB_TEST_OUT_DIR` | where `run.json`, sign-in state, screens and reports go; default `.test-results/kit` |
| `WB_TEST_FIXTURES_DIR` | fixture folder, set by `defineKitConfig({ fixturesDir })` |
| `WB_TEST_KEEP=1` | keep the workspace after the run (for debugging) |

`WB_TEST_RUN_KEY` is set by the kit itself for the workers. It is the run's API key, lives in the environment only, and is removed from what launched browsers see.

## Fixture files

Keep the tests in a folder the package layout does not know (Sample Ops uses `e2e/`): a folder named `tests/` is read by `wb` as access tests, and anything else in it is an `unknown_file`.

`e2e/fixtures/<nn>-<table>.yaml|csv`, loaded in numeric order.

```yaml
key: title            # the column whose value names the row in tests (openRecord('work_orders', 'WO-0001'))
rows:
  - title: WO-0001
    site: { $link: sites/North Depot }          # a row loaded earlier: <table>/<row key>
    technician: { $link: technicians/Tara Fieldworker }
    member: { $user: technician }               # the id of the run's test user holding that role
```

CSV: a header row whose first column is the key column; a blank cell is an absent value. Use fictional data only: names of people that do not exist, `@example.test` addresses, phones `+91900000xxxx` (the one synthetic set).

## What each Sample Ops fixture asserts

| file | used for |
| --- | --- |
| `10-sites.yaml` | the site a work order is for (required link) |
| `20-technicians.yaml` | the technician row, tied to the `technician` test user so row scopes match |
| `30-work_orders.yaml` | `WO-0001`: the journey assigns, starts, completes and invoices it; `customer_phone` is masked for dispatcher, supervisor and technician and hidden for finance and viewer |

## The test fixtures

`import { test, expect } from '@wb/test-kit/fixtures'` gives `asRole`, `workspace`, `openTable`, `openRecord`, `fillForm`, `fireTransition`, `expectState`, `expectField`, `expectMasked`, `expectDenied` and `screenshotIf`. `expectDenied` checks both sides: not offered in the UI **and** refused by the server; a UI that hides what the server allows fails with `denied_ui_only`.

## The no-values rule

Failures carry a code and keys (table, column, transition), never a record value. Reporters print only the code; an error's `cause` is never printed. Traces (`retain-on-failure`) and screenshots (`screenshotIf`) are written under the out dir and can show data: do not upload that folder from CI.

## Stable API

`packages/test-kit/api-surface.json` freezes the runtime export names and parameter counts (types are not frozen). A removed or changed name fails `api-surface.test.ts`; the fix is a major version bump in `package.json` and a new snapshot (`UPDATE_API_SURFACE=1 npm -w @wb/test-kit test`) in the same PR.
