# Your first workflow

You will read how the `work_order` workflow lets a dispatcher assign an open order, change who may do it, test the change, and ship it with a plan. It builds on [Your first workspace](first-workspace.md); the workspace and the key from that page must exist.

1. Open the transition file. A transition moves an order from one state to another and says who may do it.

<!-- snippet: examples/sample-ops/workflows/work_order/transitions/assign.yaml#L1-L12 -->
```
key: assign
name: Assign
fromStateKey: open
toStateKey: assigned
formKey: null
isAutomatic: false
systemOnly: false
priority: 0
condition: null
allowedRoles:
  - dispatcher
checks: []
```

2. Read the sample that tests it. A sample names the transition, who acts, and what you expect.

<!-- snippet: examples/sample-ops/workflows/work_order/samples/assign_ok.yaml#L1-L10 -->
```
key: assign_ok
name: Dispatcher assigns an open order
transition: assign
actor:
  attributes: {}
  roles:
    - dispatcher
input: {}
expected:
  committed: true
```

3. Edit the file in your copy of the package: add a second role under `allowedRoles` (for example `supervisor`, an existing role in the workspace). Add a sample next to `assign_ok.yaml` for that role, with the same shape.

4. Run the tests. Function and rule tests run locally. With `--env` the workflow samples also run on the server, against the deployed workflow.

   ```
   wb test
   wb test --env dev
   ```

   The second command only passes the new sample after step 6.

5. Check what would change and make a plan.

   ```
   wb diff --env dev
   wb plan --env dev
   ```

   Expect one change to the `assign` transition. A key may not change grants: if the plan reports `principal_cannot_grant`, the change touches roles or access and an owner must do that part in the app.

6. Ask a second admin to approve the plan ([approval flow](../guides/approval-flow.md)). Then apply and verify.

   ```
   wb apply --env dev --plan <plan id>
   wb verify --env dev
   ```

7. Run `wb test --env dev` again. Every sample, including the new one, should pass. To try the order in the app, create a work order and assign it as a user with the dispatcher role. To go further, see [promote dev to qa to prod](../guides/promote-dev-qa-prod.md).

Next: the [guide index](../guides/README.md).
