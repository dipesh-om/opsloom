# Scenario 4: payments

An invoice is paid online. The platform learns of the payment from the provider, records it, and posts two ledger lines that move the amount from a clearing account to a revenue account.

Background: [ledger and payments](../concepts/ledger-and-payments.md), [reports](../concepts/reports.md), [workflows and transitions](../concepts/workflows-and-transitions.md).

All data in this story is fictional.

## The story

Finance invoices a completed work order. The customer gets a payment link and pays. The provider (Razorpay) tells the platform the link was paid. The platform checks the call, marks the payment request paid, optionally writes the status back to the invoice row, and, if the connector has ledger accounts, posts the money to the ledger once.

This story describes what the platform code does. Sample Ops as shipped does not run all of it. The gaps are listed under "Things to know", and the diagrams mark the parts that are not wired.

## How the platform does it

Open the [sequence diagram](diagrams/04-payments-sequence.html). It is an animated trace of one payment. The first three messages (dashed) are the creation of the link and its write-back to the invoice, which Sample Ops does not wire. The rest is the webhook: verify, ask the provider, apply, post.

Open the [data flow diagram](diagrams/04-payments-dataflow.html). It shows where the money goes once captured (ledger entries and balances) and the two ways to read it. Reports read table rows such as invoices. The ledger is read through its own API.

In short:

- The payments webhook is `POST /v1/integrations/webhooks/:connectorId`. It is separate from the inflow webhook in scenario 3 and uses a different signature check: `X-Razorpay-Signature`, HMAC-SHA256 over the raw bytes, with the webhook secret the platform generated.
- When the connector has a ledger config, the platform asks the provider for the payment link (a read-only call) and trusts the provider's status and amount, not the webhook body. If that lookup fails, the event is stored as pending and reconcile applies it later. Without a ledger config there is no lookup: the status and amount in the webhook body are applied, so the request is marked paid and written back to the bound row if there is a binding, and nothing is posted to the ledger.
- Applying a payment writes the event row first (this is the dedupe), updates the payment request, then runs the write-back to the bound row.
- A ledger post uses the idempotency key `pay:<connectorId>:<paymentId>`, so a repeated event cannot post twice.
- Setting the ledger accounts, `PUT .../payments/connectors/:id/ledger`, needs both `manage_integrations` and `ledger_post`.

## The config

The invoice row is where a payment would show. Its columns are the amount, a `paid` checkbox and a `payment_link` URL.

<!-- snippet: examples/sample-ops/tables/invoices/table.yaml#L11-L31 -->
```yaml
  - key: amount
    label: Amount
    options:
      currency: INR
      precision: 2
    position: 3
    type: currency
  - key: label
    label: Label
    position: 1
    required: true
    type: text
  - defaultValue: false
    key: paid
    label: Paid
    position: 5
    type: checkbox
  - key: payment_link
    label: Payment link
    position: 4
    type: url
```

The `invoice` transition is where a payment step would hook in. It has no pre-calls and no commit effects.

<!-- snippet: examples/sample-ops/workflows/work_order/transitions/invoice.yaml#L10-L16 -->
```yaml
allowedRoles:
  - finance
checks: []
preCalls: []
transforms: []
mappings: {}
commitEffects: []
```

Finance can read the ledger, nothing more.

<!-- snippet: examples/sample-ops/workspace/roles/finance.yaml#L1-L5 -->
```yaml
key: finance
name: Finance
description: Invoices completed work
permissions:
  - ledger_read
```

## Things to know

- **No link is created by the package.** The `create_payment_link` operation exists and writes the URL into a bound row, but `invoice` has no pre-call that calls it, so `payment_link` stays empty.
- **No ledger config.** The Sample Ops sandbox connector (added by the seed script, with fictional test keys) has no ledger accounts. With no ledger config there is no provider lookup, so a payment event is applied from the webhook body: the payment request is marked paid, the bound row is written back if there is a binding, and nothing is posted to the ledger. Someone with `manage_integrations` and `ledger_post` must set the accounts.
- **No binding.** Write-back needs a `payment_bindings` row for the table, made through the API. The package has none. The writable targets are a status (single select or text), amount paid (number or currency), paid time (datetime) and payment URL (url or text). A `paid` checkbox is never a valid target, and the invoice has no status, paid-time or amount-paid column.
- **The workflow route is unused.** A workflow can post to the ledger with the `ledger_post` commit effect. `invoice` has none.
- **No reconciliation report.** A report source can only be a table or a state-time view, so it cannot read ledger entries. The ledger is read through its API: entries and balances need `ledger_read`, which `finance` holds. We added no report.
- **No live provider in the stack.** The default provider base URL is Razorpay's. The only mock is the one the server integration specs point at; the Sample Ops stack does not. The end-to-end path is exercised by those specs, not by this package.
- **Not drawn:** refunds, reversals and manual posts, and the catch-up backfill for payments made before accounts were set.
- **Not verified:** we found no wiring that points the T1 or T2 stacks at the mock. The page was written from the code. No stack was called.

## Try it on a T1 stack

The honest check today is the server integration specs, which run the full path against the Razorpay mock: `apps/server/test/integration/payments_ledger.int-spec.ts` and `payments_webhook.int-spec.ts`. Do not start the mock server by hand on a shared machine; it listens on a fixed port by default.

On your own stack you can check the pieces the package does have:

1. Apply the package (see the [CLI reference](../reference/cli.md)).
2. As a user with `ledger_read` (finance), call the ledger entries and balances routes. With no payments they are empty.
3. As a user with `ledger_post`, create the two ordinary ledger accounts (a clearing account and a revenue account, neither a system account, with different keys) and an INR bucket that allows negative balances, because the clearing account is debited. Ledger configuration is refused if any of these is missing.
4. As a user with `manage_integrations` and `ledger_post`, set the ledger accounts on the sandbox connector. A live connector needs the workspace owner for this call.
5. A payment is still not posted until a provider call reaches the webhook.

## Related

- [Ledger and payments](../concepts/ledger-and-payments.md)
- [Reports](../concepts/reports.md)
- [Workflows and transitions](../concepts/workflows-and-transitions.md)
- [Integrations reference](../reference/features/integrations.md)
- [All diagrams](diagrams/index.html)

Back to [scenarios](README.md).
