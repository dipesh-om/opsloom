# Approval flow

There are two kinds of "second person" in Sample Ops. This page covers both: the four-eyes step on one workflow transition (`invoice`), and the second approver a plan needs before `wb apply` will ship it. It assumes the workspace and API key from [Your first workspace](../getting-started/first-workspace.md).

## The four-eyes step in the work_order workflow

1. Open the `invoice` transition. The `fourEyes` setting says the person who invoices must not be the person who performed `complete`.

<!-- snippet: examples/sample-ops/workflows/work_order/transitions/invoice.yaml#L10-L11 -->
```
allowedRoles:
  - finance
```

<!-- snippet: examples/sample-ops/workflows/work_order/transitions/invoice.yaml#L19-L20 -->
```
fourEyes:
  notActorOf: complete
```

2. To add the same rule to another transition, set `fourEyes` in that transition file to `notActorOf: <key of an earlier transition>`. `null` means no rule, as in `complete.yaml`. To remove it from `invoice`, set `fourEyes: null`.

3. Add a sample for the change. A sample in `workflows/work_order/samples/` names the transition, the actor and the expected result (see [Your first workflow](../getting-started/first-workflow.md)). Then run the tests and lint.

   ```
   wb lint
   wb test
   ```

   `wb test` runs function and rule tests locally. The workflow samples only run on the server, with `wb test --env dev`, once the change is applied.

## Plan, second approver, apply

A change to the package is shipped with a plan. When the workspace policy has four eyes on, someone other than the person who made the plan must approve it.

4. Make the plan. It prints a plan id. Exit code 1 means it is blocked.

   ```
   wb plan --env dev
   ```

5. Ask a second admin (a user with `manage_workspace`) to approve that plan id. Be aware of the limits today:

   - The approval is a session call, not an API key call: `POST /config/plans/<plan id>/approve` as a signed-in admin. An API key cannot approve.
   - There is no screen for it in the app yet, although the CLI message says "approve it in the app".
   - If you approve your own plan, it is recorded but does not count.

6. Apply the approved plan, then check it.

   ```
   wb apply --env dev --plan <plan id>
   wb verify --env dev
   ```

   `wb apply` without `--plan` makes a plan and exits 1 with its id. It never approves for you.

7. Remember that the plan can still be blocked for other reasons. A `fourEyes` change is a plain edit to a transition and normally applies; changes to roles, module access or grants are refused for an API key (`principal_cannot_grant`) and need an owner in the app.

See also: [Mask a column](mask-a-column.md), [Your first workspace](../getting-started/first-workspace.md), [Workspace tests](workspace-tests.md).
