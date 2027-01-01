# CE-L5e: Razorpay QR codes (design, draft)

Scope: generic platform feature (a UPI QR a payer scans, as an alternative to a payment link). No customer data or credentials; no new migration file (no schema change is planned: see "Storage"); secrets stay write-only; Razorpay is only ever called through the guarded transport and the scripts/mocks Razorpay mock in tests.

CE-L5a to d are on main (capture posts to the ledger, refund op, refund reconcile, refund webhooks, backfill). They are keyed on a payment **request** (`payment_requests`) and on three read paths: the webhook verify, the reconcile job and the ledger backfill, all of which call the connector's `fetch_payment_link` with `{ requestId }` and read `status`, `amountPaidMinor`, `providerId`, `paymentUrl`, `expiresAt` and `payments[]` (provider payment ids with amounts). CE-L5e adds QR codes on that spine, so a QR capture is verified, applied, posted to the ledger and refunded by code that already exists.

## Assumptions about Razorpay (UNVERIFIED until checked against the provider docs; the mock encodes them)

- `POST /v1/payments/qr_codes` with `{ type: "upi_qr", name, usage: "single_use", fixed_amount: true, payment_amount, description, close_by, notes }` returns an entity with `id` (`qr_...`), `image_url`, `status` (`active` / `closed`), `payments_amount_received`, `payments_count_received`, `close_by`, `close_reason`, `notes`.
- `GET /v1/payments/qr_codes/:id`, `POST /v1/payments/qr_codes/:id/close`, `GET /v1/payments/qr_codes/:id/payments` (captured payments: `id`, `amount`, `status`).
- **No unique reference on a QR code** (a payment link has `reference_id`). Idempotency therefore cannot lean on a duplicate-reference refusal; see "Create".
- Webhooks: `qr_code.created`, `qr_code.credited` (`payload.qr_code.entity` and `payload.payment.entity`), `qr_code.closed`; the QR entity echoes our `notes`.
- Refunds work on the payment id, so the existing `refund_payment` and `fetch_payment_refunds` serve a QR payment unchanged.

## Storage (no schema change)

A QR request is a normal `payment_requests` row: `provider_id` = the QR id (`qr_` prefix tells it from a link's `plink_`), `qr_url` = Razorpay's hosted `image_url` (https), `payment_url` null, `expires_at` = `close_by`, `status` follows the same machine (`creating`, `created`, `paid`, `expired`, `cancelled`, `error`). `allow_partial` is always false (fixed amount, single use). The DTO comment "the upi:// intent, not the image" is updated to say what the column holds per provider.

## Operations (seeded rows descriptive, code registered natively)

- `create_qr_code`: same inputs as `create_payment_link` (reference as the idempotency key, amountMinor, description, expiresInMinutes, row linkage, write-back of the URL once) minus customer notification fields, which a QR has no use for.
- `fetch_payment_link` becomes polymorphic by the request's `provider_id` prefix: for `qr_` it fetches the QR and its payments and returns the **same output shape**, so webhook verify, reconcile and backfill need no change. Status: captured payments >= amount -> `paid` (a create or lookup answer carries no captured payments, so it never marks a request paid: an adopted QR is bound `created` and verify / reconcile read the money; status and paid paise come from the same captured payments, so an authorized-not-captured payment is not "paid"); `active` -> `created` / `partially_paid`; `closed` is read by `close_reason` (see "Close reasons"); anything we cannot name is a soft, retryable answer, never a permanent refusal or a guess.
- `cancel_payment_link` closes a QR (`.../close`) for a `qr_` request.
- `find_by_reference` for a QR (lost-answer recovery): page through the QR list (100 per page, newest first, `from`/`to`/`count`/`skip` as the docs list them), first in the window from 10 minutes before the request row to an hour after it, then everything since, up to 50 pages each, and match `notes.wb_ref`; a window that is full with no match is *unknown* (nothing is created), never *none*; several matches resolve to the oldest (our provider reference, `wb_` + 32 hex with a checksum in the hex: the column's CHECK allows that shape only, and this change adds no migration), never a new QR for a repeat.

## Create (no duplicate refusal, so look first)

Every create attempt after the first (the request row exists in `creating`) first looks for a QR whose `notes.wb_ref` equals the stored provider reference and adopts it; only when none is found does it create. A lost answer after a real create is the one case that can still leave an extra QR (the lookup window or the list lagging); it is bounded: the extra QR has no request, a payment to it arrives with an unmatched `notes.wb_ref` and is recorded `unmatched` (existing behaviour), not applied, and is visible for a person. This risk is stated in the docs, not hidden.

## Webhooks

`razorpay.webhook.ts` maps `qr_code.credited` to `paid` and `qr_code.closed` to `expired` / `cancelled` using the QR entity's `id` as `providerId` and `notes.wb_ref` as `providerReference`. As for links, the body is never trusted for money: the existing `#verify` asks `fetch_payment_link` and the provider's answer decides status, amount and payment ids. The event key is `qr_code.credited` + qr id + payment id, so two payments to one QR are two events, and a redelivery is a duplicate.

## Ledger and refunds

Nothing new in `payment-apply.ts` / `payment-ledger.ts`: the verified `payments[]` is posted under `pay:{connector}:{payment_id}`; refunds post under `refund:{connector}:{refund_id}`. A QR payment is covered by the same tests by running the existing posting specs against the QR lookup shape.

## Slices

1. Mock routes (`scripts/mocks/routes/razorpay.mjs`) + pure helpers (`razorpay.qr.ts`: input parse, body, entity mapping, status) + unit specs.
2. `create_qr_code`, polymorphic `fetch_payment_link` and `cancel_payment_link`, `find_by_reference` for QR; seeded operation rows; install lists the new key.
3. Webhook mapping and event key; integration specs (create, replay, webhook, reconcile, ledger post once, refund) against the mock.
4. Docs (`docs/reference/features/integrations.md`), contract spec, PR evidence.

## Open questions for the owner

- Is `usage: single_use, fixed_amount: true` the only shape wanted (a reusable per-terminal QR is a different feature)?
- Confirm the Razorpay assumptions above against the provider docs before slice 2 merges (the mock only proves our code agrees with itself).

## Close reasons (source and limits)

Source: Razorpay API docs, "Close a QR code" (`razorpay.com/docs/api/qr-codes/close`), read 16 Oct 2026. `close_reason` is documented as `on_demand` (closed through the API or Dashboard), `paid` (a single-use code closed by its payment) and `null` while the code is open. **No reason is documented for an expiry at `close_by`.** The earlier `on_demand_expired` was our mock's invention; it is still read as expired if it ever appears, but nothing depends on it. The mock now closes an expired code with `close_reason: null`.

Mapping (`mapQrStatus`): captured money >= amount -> `paid`; `active` -> `created` / `partially_paid`; closed with `paid` -> *unknown* unless the captured payments cover the amount (see Follow-ups); `on_demand` -> `cancelled`, unless `closed_at >= close_by` (then `expired`); any other or missing reason -> `expired` once `close_by` has passed (or `closed_at >= close_by`), otherwise *unknown*. Unknown makes `fetch_payment_link` answer a retryable 503, so reconcile tries again; the row stays `created` and is never cancelled or failed on a guess. Not checked against the live API: the exact fields of the fetch-by-id and list responses (`closed_at`, `created_at`, `notes`), and whether the list accepts `skip`; smoke-checklist item 8 covers them.

## Follow-ups (ELM-1720)

- **`paid` needs money.** `close_reason: paid` alone is not a payment: with no captured payment covering the amount (authorized only) `mapQrStatus` answers unknown, so fetch is a retryable 503 and nothing posts. The create / adoption path no longer reads `payments_amount_received` at all.
- **`payment_amount` in the create answer.** The docs sample for a single-use fixed-amount `upi_qr` returns it (read 16 Oct 2026, razorpay.com/docs/api/qr-codes/create), but the field description does not promise it. A fresh create answer without it is accepted (we sent the single-use fixed-amount body); one that states another amount is refused. A QR found by the lookup must state the same amount to be bound.
- **`close_by` limits conflict in the docs**: the create page says at least 2 minutes, the entity page 15 minutes, and a warning on both caps a single-use code at 2 hours (a longer `close_by` is overridden and the real one returned). We store the returned `close_by`; a request asking for longer than 2 hours may therefore expire sooner than asked. Check in the sandbox (Q4).
- **Grace rule (accepted).** A QR closed `paid` with no captured money is unknown until a day past `close_by`, then `expired` (an authorization that failed or was refunded). If such a payment were captured by hand after that, the row would already be `expired` and reconcile does not read expired rows again: accepted, because UPI QR payments are captured at once (there is no authorize-then-capture step for UPI); the money would be visible in the provider dashboard. End-to-end test: "grace rule end to end".
- **Adoption never binds a closed state over money.** A QR found by the lookup is bound `created`, or `cancelled` / `expired` only when it reports no money received and a reason other than `paid`; if the list omits `close_reason` and `payments_amount_received` is above zero it stays `created`, so verify / reconcile read the payments.
- **Lookup windows and clocks.** Until the request row is an hour and five minutes old the lookup reads everything since it (one definitive read); after that it reads the hour after the row first (`to` is always in the past, never sent in the future), then everything since. Up to 50 pages per read, so a lookup can make up to 100 sequential list calls on a very busy account; the call's own time budget applies.
- **No-ledger connectors trust the webhook body (assumption from #300, unchanged).** Only a connector with ledger accounts has its webhook verified with the provider (`webhook.service.ts`); for one without, `payments_amount_received` in the signed body moves the request. This is safe only because a real UPI QR has no authorize step, so that field counts captured money. Our mock counts authorized payments in it; the test "a connector without ledger accounts still records a QR payment and posts nothing" pins today's behaviour.
- **Lookup limits (tested in `payments_razorpay_qr.int-spec.ts`).** One read is at most 50 pages of 100 (5000 QR codes); a full read with no match is *unknown*, never *none*, so nothing is created. A lookup is at most two reads, so at most 100 list calls. A found QR whose `payment_amount` is missing or `null` is not bound (unknown). When a request stays pending for these reasons it is not retried into a duplicate: the stuck request is visible in the requests list for a person, and a later retry (when the window has fewer QR codes in it, or the provider states the amount) can still adopt.
