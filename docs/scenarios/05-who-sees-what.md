# Scenario 5: who sees what

How Sample Ops decides which work orders a person sees, which cells of a row are masked, who may reveal a masked phone number, and how an owner checks the result. All data is fictional.

## The story

Sample Ops has five roles on the work orders table: dispatcher, finance, supervisor, technician and viewer. A technician opens the work order list and sees only the rows assigned to them. The view scope compares the technician on the row to the signed-in person. On the rows they do see, the customer phone number is masked to its last four characters.

A dispatcher and a supervisor also see the phone masked. Finance and viewers do not see the column at all. Revealing a full number is a separate permission, `unmask_data`, and only the supervisor role holds it. A supervisor asks for one cell at a time and must give a reason, and every reveal is written to the audit log before the value is returned.

When someone asks why a role sees what it sees, an owner calls the explain endpoint for a table and a role or a member, and gets the access plus a plain reason for each decision.

The role file for the technician says "Works the jobs of their own region". The scope on `work_orders` is by assignment, not by region: the region-based scope in the access tests is on the `sites` table. This page describes what the work orders file does.

## How the platform does it

- [Architecture: who sees what](diagrams/05-who-sees-what-architecture.html). Read it left to right: the package files on the left, the access resolver in the middle, the readers on the right. The access service turns the grants into a row filter and a set of masked columns, and the row read, the unmask service and the explain service all start from that one result.
- [Sequence: unmask and explain](diagrams/05-who-sees-what-sequence.html). The top half is a reveal: the controller hands the request to the unmask service, which re-checks access and writes the audit entry before it returns the value. The refusal path writes a separate denied entry. The bottom half is the explain call, which uses the same access functions as enforcement.

Three things are worth knowing. A row the reader may not see answers as not found, so a refusal does not confirm that the row exists. A masked cell can be hidden for a row whose workflow state locks the column. A refused reveal is recorded as `data.unmask_denied`, but the number of such entries per person is rate limited.

Sample Ops does not give any role the `manage_access` permission, which the explain endpoint needs. Who may call it is therefore decided outside the package, by an owner.

## The config

The technician grant: edit and view, with a view scope on the assigned technician.

<!-- snippet: examples/sample-ops/tables/work_orders/access.yaml#L18-L26 -->
```
  - actions:
      - edit
      - view
    role: technician
    scopes:
      view:
        ==:
          - var: row.technician.member
          - var: actor.id
```

The column levels for the customer phone, one per role.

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

The mask itself, on the column.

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

The permission that lets a supervisor reveal the number.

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

The access test for the reveal. A masked column is written `hidden` in a test, because masked counts as hidden in the effective access.

<!-- snippet: examples/sample-ops/tests/access/supervisor_unmask_is_audited.yaml#L1-L9 -->
```
key: supervisor_unmask_is_audited
description: A supervisor sees the customer phone masked and may reveal it with unmask_data (each reveal is audited)
role: supervisor
table: work_orders
actions:
  edit: true
  view: true
columns:
  customer_phone: hidden
```

## Try it

1. Start a T1 stack, then apply Sample Ops as in [Your first workspace](../getting-started/first-workspace.md).

   ```
   node scripts/stack.mjs up my-stack 554 --tier t1
   ```

2. Create a technician and a supervisor member, and assign one work order to the technician. The package has no seed members, so this is a step you do yourself in the app.
3. Sign in as the technician and list the work orders. Only the assigned rows appear, and `customer_phone` shows its last four characters.
4. Sign in as the supervisor and call the unmask route with a reason of at least ten characters that does not contain the number.

   ```
   POST /v1/tables/<table id>/rows/<row id>/columns/customer_phone/unmask
   {"reason": "Customer asked us to call back about the visit"}
   ```

5. Read the audit log as an owner and look for a `data.unmask` entry. Then repeat step 4 as the technician: you get `missing_permission` and a `data.unmask_denied` entry.
6. As an owner, call `POST /v1/tables/<table id>/explain` with `{"as": {"userId": "<technician member id>"}}` and optionally a `rowId`. Using `{"roleKey": "technician"}` instead explains the role alone, and a scope on the person's id cannot match there, so use a member id to see the row scope.
7. Run the access checks with `wb verify --env local --dir examples/sample-ops`; see [Mask a column](../guides/mask-a-column.md) for what they cover.

## Related

- [Access and masking](../concepts/access-and-masking.md)
- [Workspaces and tenancy](../concepts/workspaces-and-tenancy.md)
- [Mask a column](../guides/mask-a-column.md)
- [Run the stack locally](../guides/run-the-stack-locally.md)
