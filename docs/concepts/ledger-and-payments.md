# Ledger and payments

## What it is

The platform has two money modules. They work together but are separate.

**The ledger** is a per-workspace, double-entry, append-only record of money. Each entry is one business event with two or more signed lines. The lines of an entry add up to zero for each currency. A line sits on one account in one bucket.

- An **account** says who or what holds money, for example `customer:42` or `@external`. A key that starts with `@` is a system account. Every workspace has `@external` (money crossing the boundary) from the moment it is created; you cannot create or remove system accounts.
- A **bucket** is a named category of money with one currency and an allow-negative flag, for example `deposit`.
- An **entry** is immutable. You never edit or delete it. You post a reversal that negates it.
- A **balance** is the sum of the lines of one account in one bucket. A trigger keeps a cached copy of it.

Amounts are integers in minor units (paise). `₹1,000.00` is `100000`. The API carries them as strings, so nothing is ever rounded.

The ledger requires only that each entry sums to zero. What plus and minus mean is the workspace's choice. The platform's own producers use plus for "this account's balance in this bucket goes up" and minus for "it goes down".

**Payments** are provider connectors. Razorpay makes payment links, QR codes and refunds. Cashfree makes terminal QR codes. A signed webhook from the provider drives a status machine, and a reconcile job catches what the webhooks miss. When a Razorpay connector has ledger accounts configured, each captured payment and each refund is also posted to the ledger, in the same transaction.

Note: the integrations reference also talks about a "ledger". That is the log of connector calls, not money. This page is about the money ledger.

## How it works

The overview diagram shows the producers, the one writer, the tables, and the payment path.

[Open the overview diagram](diagrams/ledger-and-payments.html)

### One writer, six producers

Only `LedgerPoster` writes entries (`apps/server/src/modules/ledger/ledger-poster.ts:82`). Six producers call it, all inside the caller's own transaction, so a post commits or rolls back with the business change:

1. the workflow effect `ledger_post`;
2. manual requests that a second person approves;
3. payment capture and refund;
4. openings and the cut-over;
5. the historical import;
6. the birthday rule, which a system scheduler (`wb_birthday`, every 30 minutes) runs for each table that has one enabled (`apps/server/src/modules/birthday/birthday-rule.service.ts:185`).

Each entry is posted inside a savepoint. A refusal shows up at once, rolls back only that entry, and leaves the caller's transaction usable. Every entry writes an audit row (`ledger.post`, `ledger.reverse`, `ledger.opening` or `ledger.historical`).

[Open the posting diagram](diagrams/ledger-posting.html)

### Tables and entry kinds

| Table | What it holds |
|---|---|
| `ledger_buckets`, `ledger_accounts` | the categories and the holders. Both are archived or kept, never deleted. |
| `ledger_entries`, `ledger_lines` | the immutable entries and their signed lines |
| `ledger_balances` | the cached balance per (account, bucket). The app can only read it. |
| `ledger_counters` | the per-workspace sequence number and post lock |
| `ledger_settings` | the settlement bucket, the outstanding buckets and the cut-over time |
| `ledger_manual_requests` | the four-eyes queue |
| `ledger_drift_reviews`, `ledger_force_log` | immutable review and force records |

All of them are per workspace and sit behind the workspace wall (row-level security). They are defined in `db/migrations/0001_init.sql` (the ledger tables start at line 1208). The application role has no delete grant on any of them, and triggers refuse updates to entries and lines.

An entry has one of six kinds:

| Kind | Meaning |
|---|---|
| `posting` | an ordinary business event |
| `transfer` | one entry that moves value between accounts or buckets |
| `reversal` | the exact negation of one earlier entry, at most once |
| `opening` | an account's carried-over balance at migration |
| `down_payment` | money received ahead of a service, only in the `down_payment` bucket |
| `refund` | money going back out to a payer |

`historical` is a flag, not a kind. A historical entry shows in lists but is never part of a balance.

### Amounts and idempotency

A posted entry needs 2 to 200 lines (a workflow effect allows 2 to 20), no zero line, and a zero sum per currency. The currency must equal the bucket's. Buckets accept only `INR` for now (`packages/types/src/ledger.ts:81`). A reason is optional on a post, and when given it is 1 to 2000 characters. `source` is a small JSON object with ids only, never personal data.

Every entry carries an idempotency key that is unique per workspace. The poster also stores a hash of the whole request.

- Same key and same hash: a replay. The stored entry is returned and nothing is written.
- Same key and a different hash: the post is refused with `idempotency_mismatch`.
- Two posts at the same moment with one key: the database serialises them, and the loser becomes a replay.

Key prefixes say who posted: `wf:` for workflows, `pay:` for payments, `birthday:` for the birthday rule, `manual:`, `refund:`, `open:`, `dp:` and `hist:`. Only some are reserved. `wf:`, `pay:` and `birthday:` are naming conventions that nothing enforces. The poster refuses `manual:`, `hist:`, `open:` and `openrev:`, `refund:` and `dp:` keys from the wrong producer (`apps/server/src/modules/ledger/ledger-post-input.ts:84` and `:213`). The database reserves `open:`, `openrev:`, `dp:`, `refund:` and `hist:` (`db/migrations/0001_init.sql:8714`, and `:8726` for `dp:`), and does not check `manual:` on entries. It only ties an approved manual request to its `manual:{id}` entry (`:9013`).

### Accounts, buckets and settlement

- **Buckets** are created and edited through the API. A bucket's key and currency are fixed once a line uses them. A bucket can be archived, but not while an account holds a balance in it, and not while the settings name it. An archived bucket accepts only reversals.
- **Accounts** are created when a workflow effect has `ensureAccounts` on, or by the history import or the birthday rule when its `ensureAccounts` is on. There is no account-create route. System accounts (`@…`) are created only by server code and are never checked for negative balances.
- **allowNegative** is off by default. An ordinary account cannot go below zero in a bucket that does not allow it. The refusal is `ledger_insufficient` (409). Refund entries, historical entries and system accounts are exempt. The `down_payment` bucket can never allow negatives. A payment connector's bucket must allow them, because the clearing account is debited.
- **Settings** hold the settlement bucket and the outstanding buckets, used by openings. They also hold the cut-over time. That time is set once, by the cut-over route, and then frozen.

### Posting from a workflow

The `ledger_post` effect (kind at `packages/types/src/pipeline.ts:101`, schema at `:74`, line cap `LEDGER_POST_MAX_LINES` at `:67`) lives on a transition. Its account and amount are templates or expressions, and its bucket is a literal key. For example, a transition on an `invoice` table can post `customer:{{row.id}}` plus `100000` and `@sales` minus `100000` in the `deposit` bucket.

- **At publish**, the server checks the shape, the buckets, the currencies, reserved keys, literal sums and that the post comes after every other effect. For `kind: down_payment` it also checks `ledger_down_payment_shape`: literal lines may touch only the `down_payment` bucket, and the effect must credit at least one ordinary (non-`@`) account with a positive amount (`apps/server/src/modules/ledger/ledger-post-validate.ts:144`). Publishing a version that contains a `ledger_post` needs the `ledger_post` permission and is audited as `workflow.ledger_post` (`apps/server/src/modules/engine/activation-gates.ts:154-164`).
- **The effect's `kind`** is `posting` (the default), `transfer`, `down_payment` or `reversal` (`LedgerPostConfigSchema` in `packages/types/src/pipeline.ts`). A `refund` is not authorable.
- **A `reversal` undoes an earlier post of the same run.** It has no lines: `{ "kind": "reversal", "reverses": "late_fee", "reason": "Waived" }`. `reverses` is the key part of the post to undo (its `key`, or its effect key when it has none) and may be a template; `reason` is required. The ledger finds the newest post this run made under that part, in any earlier move, and posts its exact negation, linked to it. The move is refused, and nothing changes, when the run has no such post (`ledger_reversal_not_found`) or its newest one is already reversed (`ledger_already_reversed`): a second revert never reaches back to an older post. To undo one of several posts, give each its own key, such as `late_fee-{{row.month}}`. A post of another run, a manual entry, an opening or a payment cannot be reversed this way.
- **At run time**, the key is `wf:{run}:{move}:{part}`, or `dp:wf:{run}:{move}:{part}` for a down payment (`workflowKey` in `ledger-workflow-post.ts:10`). The move number is the run's lock version, so a retry of the same move renders the same key, and a new move posts again.
- **A refusal rolls the whole move back.** The effects and the post share one transaction. All or nothing.
- **A dry run** renders the planned lines but cannot predict a `ledger_insufficient` refusal, because it reads no balance.

[Open the workflow posting diagram](diagrams/ledger-workflow-post.html)

### Manual entries, reversals, transfers, refunds, down payments

A manual post or reverse is a request. A person with `ledger_request_manual` files it. A different person with `ledger_approve_manual` approves it. The database also checks that the two are different people.

- The request is validated like a real post, so one that could never post is refused at once.
- Approval posts in the same transaction as the decision. If the poster refuses, the request stays pending.
- The requester can cancel. The approver can reject with a note.

[Open the manual request diagram](diagrams/ledger-manual-requests.html)

Other kinds:

- **Reversal.** It copies the target's lines negated, and the database checks the exact negation. It is reachable by manual approval, by a workflow `ledger_post` effect with `kind: reversal` (its own run's posts only), by an opening recompute and by a failed refund.
- **Transfer.** `kind: 'transfer'`, on a manual post request or on a workflow `ledger_post` effect. One balanced entry with a transfer group id.
- **Refund.** Posted by the payments code only: revenue goes down and clearing goes up, in the payment's own bucket.
- **Down payment.** Money received ahead of a service, held in the `down_payment` bucket. A workflow `ledger_post` effect with `kind: down_payment` posts one, under a `dp:wf:` key; the poster and the database enforce the shape (only that bucket, ordinary accounts credited). No route or job posts one, and nothing applies it automatically. See Limits.

### Openings, drift and historical entries

When a workspace moves from an old system, the ledger carries over what accounts already held.

- **History import** (`POST …/migration/batches/:id/ledger`, API key scope `migration:write`, inside the migration window). Each entry becomes a historical posting with a `hist:` key. It never touches a balance.
- **Opening** (`POST …/ledger/openings/recompute`). For one account, the opening is the old system's displayed balance, split into the history's sum plus a drift line in the settlement bucket. Drift is the part that history and live postings do not explain. A recompute posts generation n+1 and reverses the live one in one step. If nothing changed it does nothing.
- **Drift review.** A person lists the drift lines and acknowledges each once, with a note.
- **Cut-over** (`POST …/ledger/cutover`). It re-derives every live opening, refuses if any is stale, and then freezes the cut-over time. After that, no opening, no history import and no reversal of either is allowed.

[Open the cut-over diagram](diagrams/ledger-cutover.html)

### Payments end to end

**Connectors and operations.** Installing a payment connector needs `manage_integrations`. A live connector also needs the workspace owner and the `PAYMENTS_ALLOW_LIVE` setting. Install seeds the provider's operations and, for Razorpay, a webhook secret that is shown once. Razorpay has `create_payment_link`, `create_qr_code`, `fetch_payment_link`, `cancel_payment_link`, `resend_notification`, `find_by_reference`, `refund_payment` and `fetch_payment_refunds`. Cashfree has `create_terminal_qr`, `fetch_order` and `terminate_order`. The minimum amount is `100` minor units (₹1.00) and the currency is INR only (minimum at `apps/server/src/modules/integrations/payments/operation-kit.ts:15`, currency check at `razorpay/razorpay.operations.ts:120` and `cashfree/cashfree.operations.ts:122`, under the same directory).

**Creating a link or QR.** A workflow post-action, a form action or `POST /v1/integrations/execute` calls the operation. There is no payments route that creates a payment. The server first stores a `payment_requests` row keyed by the caller's reference, then calls the provider with no database transaction held, then stores the link. On a retry it looks the link up first, so a lost answer adopts the existing link and never makes a second one. A different amount or customer under the same reference is refused.

**Webhook capture.** The provider posts to `POST /v1/integrations/webhooks/:connectorId`. The server checks, in a fixed order: the id, a flood limit, the workspace the URL names, the body size, the header shape, and an HMAC over the raw bytes. It then maps the event and, for a Razorpay connector with ledger accounts, asks the provider read-only for the real status and amount. For such a connector the body's own numbers are never trusted for money. For any other connector the webhook applies the body's own status and paid amount.

**Dedupe and monotonic status.** The event row goes in first, with a unique key per connector. A conflict means a duplicate delivery: nothing else runs and the answer is 200. The status only moves forward. `paid` is final, the paid amount only grows, and a full payment after expiry or cancel still wins. A payment below the amount without `allowPartial` is recorded as `underpaid` and the status does not change.

[Open the status diagram](diagrams/ledger-payment-status.html)

**Posting a capture.** Each captured provider payment becomes one entry `pay:{connector}:{payment id}`: clearing minus, revenue plus. This is the whole path:

1. Save a savepoint, store the event, update the status and write the row back.
2. Post the captures. They must add up to the paid amount.
3. If the ledger refuses, roll back to the savepoint, store a `ledger_failed` event and tell the managers. The request stays open, so a redelivery or the reconcile job retries it.

So a request is never marked paid while its money is unposted. An underpaid request still posts the money it received.

[Open the capture diagram](diagrams/ledger-payment-capture.html)

**Write-back.** A binding maps a request's status, amount paid, paid-at time and link to columns of a table row. The write is made by the system actor and does not carry the originating run id on status changes, so a `row_updated` invoker (including the workflow that created the payment) can react. This is how a payment starts a workflow. A write-back failure is contained: the status and event stay, and a notification is raised.

**Refunds.** A person holding `manage_integrations` and `ledger_post` can refund a payment this platform posted. The total of live refunds is capped at the posted amount. The refund row id is the provider-side idempotency key. A provider timeout leaves the refund `unknown`, and reconcile settles it. A refund the ledger refused is re-posted by reconcile with the same key. A refund that fails after posting is reversed as `refundfail:…`.

[Open the refund diagram](diagrams/ledger-refunds.html)

### Reconciliation

A system scheduler enqueues `payments.reconcile` every 5 minutes, one job per connector. The job reads only. It never writes to the provider.

- It looks at requests that are still open, refunds that are not settled, and paid requests that have no `pay:` entry yet (the backfill for accounts set later).
- A request is looked at after 120 seconds, backs off after a failed lookup, and is given up after 10 attempts or 190 days, with one event and a notice.
- It adopts links the provider has but we lost, applies results through the same status code as the webhook, expires requests, and re-posts or reverses refunds.
- One bad row never aborts the batch. Each row has its own savepoint.
- Nothing is ever re-created. A request the provider has no record of becomes `error`.

[Open the reconcile diagram](diagrams/ledger-reconcile.html)

### Reads and statements

Reads are cached balances and entry lists. `GET …/ledger/entries` pages newest first by sequence number, and filters by account, bucket and kind. `GET …/ledger/balances?account=customer:42` returns the cached rows for one account. There are also routes for buckets, settings, manual requests, opening drift and balance verification. The builder has a payments page for connectors, the webhook URL and recent events.

### Permissions

| Permission | Lets a person |
|---|---|
| `ledger_read` | read entries, balances, buckets, settings, drift and requests. It is workspace-wide. |
| `ledger_post` | publish workflows that post, enable or change an enabled birthday rule, set a connector's ledger accounts, refund |
| `ledger_request_manual` | file a manual post or reverse, and cancel their own |
| `ledger_approve_manual` | approve or reject someone else's request |
| `ledger_manage_buckets` | create, edit and archive buckets |
| `ledger_manage_settings` | edit settings, recompute openings, review drift, cut over |
| `manage_integrations` | manage payment connectors, secrets, bindings and terminals |

## In Sample Ops

Filled in Task 25.

## Limits

These are true of the current code. Each names where to look.

- **No event comes out of money.** A payment status change reaches a workflow only through a bound row's write-back. A payment with no bound row, and every ledger post, emits no event. Payments raise notifications to people (for example `payment-apply.ts:108`), not workflow events. The workflow invoker kinds are listed in `packages/types/src/engine.ts:25`, and none is a money event.
- **Only Razorpay payments are posted to the ledger.** `PUT …/payments/connectors/:id/ledger` refuses any other provider (`apps/server/src/modules/integrations/payments/install.service.ts:237`). Cashfree captures update the request but post nothing, and there is no Cashfree refund operation.
- **The ledger HTTP surface is small.** The 20 routes in `apps/server/src/modules/ledger/ledger.controller.ts` cover entries, balances for one account, balance verification, buckets, settings, manual requests, openings, drift and cut-over. There is no route to create an account, no summed balance, no statement and no export. There is no ledger screen in the builder or ops apps.
- **Balances are a cache, checked daily.** `ledger_balances` is rebuilt from the lines by `private.ledger_rebuild_balances` (`db/migrations/0001_init.sql:9095`), which only the platform worker session may call. A job `ledger.balances.verify` is queued once a day per workspace that has posted (`ledger-balance-verify.service.ts`, `ledger-balance-verify.consumer.ts`), and `POST …/ledger/balances/verify` (`ledger_manage_settings`) runs the same rebuild on request. Both repair the cache and write the audit row `ledger.balances.rebuilt` only when it had drifted. Postings wait while a rebuild holds the workspace lock. `private.ledger_force_no_negative` (line 8873) still has no caller, so an operator cannot switch a bucket to no-negative while accounts are below zero.
- **A workflow cannot post a refund.** The `ledger_post` effect authors `posting`, `transfer`, `down_payment` or `reversal`; `refund` is for the payments code only. An effect can still move value between accounts with a balanced `posting` or `transfer`.
- **`down_payment` is posted only by a workflow effect.** No route or job posts one, and nothing applies it automatically (for example against an invoice).
- **The `payments:ops` API key scope is declared and unused.** It is in `packages/types/src/api-keys.ts:10`, but no route declares it. No ledger or payments route accepts an API key, so a key gets 403. The one ledger route open to keys is the history import (`migration:write`).
- **`ledger_read` is workspace-wide.** A holder sees every account, key and `source`. Reading only your own account is not built.
- **A parent workflow can start a child that posts.** The `ledger_post` check at the parent's publish does not see it. Publishing a workflow that posts has no second-person approval.
- **No guard on archiving a payment bucket.** Nothing stops archiving a bucket that a payment connector's ledger config names. Its captures would then fail as `ledger_failed` and be retried.
- **Currency and the minimum amount are code constants.** INR only, and 100 minor units, not per workspace.
- **Entry types are closed.** The six kinds are fixed. Any business type lives in `source` and is not indexed.
- **Config as code does not cover money setup.** Buckets, settings, connector ledger accounts, bindings and terminals are not in the config package. A config-locked workspace refuses changes to the connector routes.
- **Webhook limits are per process.** They have no global cap, so an edge rate limit is assumed.
- **Some provider request and response shapes are unverified.** The header comments of the Razorpay and Cashfree operation files list them. A sandbox run would confirm them.

## Go deeper

- Feature reference: [Integrations](../reference/features/integrations.md) (payments connectors and the money ledger sections) and [Access](../reference/features/access.md)
- Architecture: [Integrations](../architecture/deep-dives/integrations.md) and [Engine](../architecture/deep-dives/engine.md)
- Design notes: [Ledger design](../architecture/design/ce-l1-ledger.md) and [Ledger entry types](../architecture/design/sp-cb-10-ledger-entry-types.md)
