# Mask a column

You will see how Sample Ops hides most of the `customer_phone` number on a work order, which role may reveal it, and how to check that with the access tests. Setup is in [Your first workspace](../getting-started/first-workspace.md).

1. The column is masked in its table file. `kind: last` with `n: 4` shows only the last four characters.

<!-- snippet: examples/sample-ops/tables/work_orders/table.yaml#L61-L67 -->
```
  - key: customer_phone
    label: Customer phone
    mask:
      kind: last
      "n": 4
    position: 6
    type: phone
```

2. Each role gets a level for the column in `tables/work_orders/access.yaml`. Dispatcher, supervisor and technician see it masked. Finance and viewer do not see it at all (`hidden`).

<!-- snippet: examples/sample-ops/tables/work_orders/access.yaml#L30-L45 -->
```
columns:
  - column: customer_phone
    level: masked
    role: dispatcher
  - column: customer_phone
    level: hidden
    role: finance
  - column: customer_phone
    level: masked
    role: supervisor
  - column: customer_phone
    level: masked
    role: technician
  - column: customer_phone
    level: hidden
    role: viewer
```

3. Revealing the full number is a separate permission, `unmask_data`, held on the role. In Sample Ops only `supervisor` has it, and each reveal is audited.

<!-- snippet: examples/sample-ops/workspace/roles/supervisor.yaml#L1-L7 -->
```
key: supervisor
name: Supervisor
description: Runs a team; the only role that may unmask a customer phone
permissions:
  - manage_members
  - monitor_runs
  - unmask_data
```

4. To mask another column, add a `mask` to that column and one `columns` entry per role. To let another role reveal it, add `unmask_data` to its `permissions`. Granting `unmask_data` widens access: the plan reports it, and an API key may not change roles or grants (`principal_cannot_grant`), so an owner makes that part in the app.

5. Read the access tests in `examples/sample-ops/tests/access/`. A test names a role, a table, the actions it may do and the level each column must have. A masked column is written `hidden` in a test, because masked counts as hidden in the effective access.

<!-- snippet: examples/sample-ops/tests/access/technician_cannot_unmask_phone.yaml#L1-L9 -->
```
key: technician_cannot_unmask_phone
description: A technician never gets a customer phone in full
role: technician
table: work_orders
actions:
  delete: false
  view: true
columns:
  customer_phone: hidden
```

   The other three check that a technician sees only the sites of their own region, that a viewer cannot edit work orders, and that a supervisor can unmask with an audit trail.

6. Run them. Lint checks the files locally. The access tests themselves are checked on the server against the applied workspace, by `wb verify`, which sends the local `tests/access/` files with the request.

   ```
   wb lint
   wb verify --env dev
   ```

   `wb test` does not run access tests. The full package does not apply in one go on a fresh workspace (see "What to expect today" in the first workspace page), so `wb verify` can only check the tests whose roles and tables exist there.

See also: [Approval flow](approval-flow.md), [Workspace tests](workspace-tests.md), [Your first workflow](../getting-started/first-workflow.md).
