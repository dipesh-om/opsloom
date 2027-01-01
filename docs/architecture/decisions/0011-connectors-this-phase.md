# 0011. Connectors this phase

Status: accepted

## Decision

Connectors this phase: scheduled REST pull, inbound webhook, CSV import and Google Sheets (Google Sheets ships as the `google_sheets` row, now part of `db/migrations/0001_baseline.sql`, formerly `0011_inflow_google_sheets.sql`); database connectors deferred (D3); payments connectors (Razorpay, Cashfree) planned under Track H, on hold.

## Reason

Covers the common sources a workspace needs; payments are outbound actions with signed callbacks, so they live in the integrations module, not Inflow.
