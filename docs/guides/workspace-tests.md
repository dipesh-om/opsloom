# Run the workspace tests

Sample Ops ships a browser journey that runs against a throwaway workspace. The API (fixtures, settings, reports) is described in [Workspace tests with @wb/test-kit](../testing/workspace-tests.md); this page is the short path.

1. Start a stack you own and the ops app, as in [Install and run a local stack](../getting-started/install.md). Note the server and ops URLs. Do not use the shared ports. The stack must have no mail: start it without `--with mail` (`node scripts/stack.mjs reset <name> <port base> --tier t1 --with mocks`), or the test users cannot sign in (403). Run `npm ci` first so every workspace link exists.

2. Export the settings. The runner account is a seed owner who may create workspaces; its password is read from the environment only.

   ```
   export WB_TEST_PKG_DIR="$PWD/examples/sample-ops"
   export WB_TEST_ENV=local
   export WB_SERVER_LOCAL=http://127.0.0.1:<server port>
   export WB_TEST_OPS_URL=http://127.0.0.1:<ops port>
   export WB_TEST_RUNNER_EMAIL=<seed owner email>
   export WB_TEST_RUNNER_PASSWORD=<seed owner password>
   ```

   `WB_SERVER_LOCAL` is required. Without it the kit would use the port in `environments/local.yaml`, which is a shared one.

3. Run the journeys (`npm run test:e2e:sample-ops -- --list --reporter=list` only lists them and needs no stack).

   ```
   npm run test:e2e:sample-ops
   ```

   It creates a workspace named `wbtest-<time>-<id>`, loads the fixtures from `examples/sample-ops/e2e/fixtures/`, and assigns, starts, completes and invoices `WO-0001` as four roles. Then it deletes the workspace.

4. Read the results in `.test-results/kit/`: `summary.md`, `summary.json` and `junit.xml`. Failures show a code and keys, never record values. Screens and traces can show data, so do not upload that folder from CI.

5. For a faster check that needs no stack, run `wb lint` and `wb test` in the package ([first workspace](../getting-started/first-workspace.md)).

If a run leaves a server of yours listening, stop it before the next run, or the test will hit the old code.

Next: [Workspace tests with @wb/test-kit](../testing/workspace-tests.md). See also: [Approval flow](approval-flow.md), [Mask a column](mask-a-column.md).
