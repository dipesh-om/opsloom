# Add a report

You will read the `sla_breaches` report of Sample Ops, copy it into a new report, check it and ship it. A report counts or sums rows of a table, grouped by one or more fields. Start from the package copy of [Your first workspace](../getting-started/first-workspace.md).

1. Open the report. It is one file in `reports/`, and the file name is the key.

<!-- snippet: examples/sample-ops/reports/sla_breaches.yaml#L1-L26 -->
```
key: sla_breaches
name: SLA breaches
definition:
  dimensions:
    - key: sla_band
      label: SLA band
      ref: sla_band
  filters: []
  joins: []
  measures:
    - fn: count
      key: orders
      label: Orders
  source:
    kind: table
    table: work_orders
  version: 1
schedule: null
refreshOnChange: true
debounceSeconds: 300
access:
  grants:
    - actions:
        - view
      role: supervisor
  overrides: []
```

2. Read it from the top.
   - `source` is the table the report reads: `work_orders`.
   - `dimensions` are the groups. Here one group, `sla_band`, taken from the rule of the same name.
   - `measures` are the numbers per group. Here a `count` called `orders`.
   - `schedule: null` and `refreshOnChange: true` mean the report refreshes when the data changes, at most once per `debounceSeconds` (300). Its sibling `work_orders_by_region.yaml` uses a cron text, `0 6 * * *`, instead.
   - `access` lists who may `view` it. Only the `supervisor` role does.

3. Make a new report. Copy the file, then change the key, the name and the group. For example, `reports/work_orders_by_site.yaml` with `key: work_orders_by_site` and a dimension `ref: site.name`. Keep the key the same as the file name, and use a role that exists in `workspace/roles/`.

4. Check the files. Lint reads every file and reports a wrong key, a missing table or an unknown role. Use `--strict` to treat warnings as failures.

   ```
   wb lint --strict
   wb test
   ```

   `wb test` runs the function and rule tests; there is no test for a report itself.

5. See what would change, then plan.

   ```
   wb diff --env dev
   wb plan --env dev
   ```

   Expect one new `report` change. If the plan is blocked by a role or grant, an owner must create it in the app first. A report with a `schedule` is paused in any environment other than `prod` unless the environment file lists it under `schedules`; the plan says so with `schedule_paused`.

6. Get the plan approved by a second admin ([approval flow](approval-flow.md)), then apply it.

   ```
   wb apply --env dev --plan <plan id>
   wb verify --env dev
   ```

7. Run the report in the app. Sign in as a user with the `supervisor` role, open Reports and pick your report. There is no `wb` command that runs a report.

Next: [promote dev to qa to prod](promote-dev-qa-prod.md). See also: [the guide index](README.md).
