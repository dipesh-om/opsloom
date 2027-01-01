# Sample Ops

A fictional field-service workspace in the `wb` package layout. It is the platform's demo, the e2e fixture (T1 and T2 seeds) and an input of the config-as-code conformance checks. Everything in it is made up: names, phones (the `0000` range) and e-mails (`example.test`).

What is in it: sites, assets, technicians, work orders, inspections, invoices, leads and the config table `sla_policies`; the `work_order` workflow (open, assigned, in progress, done, invoiced; a four-eyes invoice, an SLA chase timer and a daily digest on a schedule) and the `inspection` workflow; forms, the `hours_plausible` function, the `labour_cost` and `sla_band` rules, two reports, the `parts_supplier` connector, the `site_import` CSV inflow, the `lead_intake` webhook inflow (deduplicated on `lead_ref`), roles with a region scope, a masked customer phone (only `supervisor` holds `unmask_data`) and access tests.

How it is used
- **T1** is `wb apply` of this package plus about 200 generated rows.
- **T2** is the same package plus about 50 000 generated rows, loaded through the migration import endpoints.
- Check it: `node packages/cli/bin/wb.mjs lint --dir examples/sample-ops --strict` and `node packages/cli/bin/wb.mjs test --dir examples/sample-ops`.

Notes
- `lead_intake` is applied without a secret: it refuses every delivery until a person mints one with `POST /v1/inflow/syncs/:id/webhook-secret`. The T1 and T2 builders do not do that.
- The payment link of an invoice to the ledger has no file kind in the format; the T1 and T2 builders add it through the API.
- The SLA chase timer is a fixed number of minutes: timers cannot read `sla_policies`, so the table is the reference the rows and the reports use.
- `labour_cost` is a rule, not a function: a calculated column can only call a rule.
- A region scope on tables uses the `region` select attribute; `memberScope` needs a member attribute, so the supervisor's scope is `team_lead`.
