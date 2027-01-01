# CE-O7 / G3: server re-check of `options_source` values, with a label snapshot

Status: proposal for Opus review (lane L1 server, coordinated with L5 forms). Source: `ui-quality/DROPDOWN-SOURCES.md` gap G3.

## Problem
A form field with `rules.options_source` (run-local only: `check.ts` refuses it on a column-bound field) takes its choices from a read-only connector
operation, but `validateForm` accepts any string or number (`validate.ts`: `typeof v === "string" || "number"`). A client can submit a value the API
never offered, and the record keeps only a bare id that reads wrongly if the API is down or renames it.

## Decisions (defaults; change on review)
1. **One new optional hook**, additive: `ServerChecks.option?(field, value, scope): Promise<{ ok: true; label: string } | { ok: false; message: string }>`,
   called for a visible, editable, shape-valid `select`/`multiselect` field with `options_source`, once per value (a multiselect checks each). Like
   `member`/`link`, absent in the browser, so the client path is unchanged. The type lives in `packages/forms` (L5's package): L5 adds it in the types/forms
   PR, or this PR adds exactly that one declaration if L5 has not landed one.
2. **The re-run** (`form-server-checks.ts`, new `option()` next to `link()`): render `options_source.inputs` against the submission scope with the SAME
   renderer the picker uses (`sourcedInputs`, moved or imported from `packages/forms`, never re-implemented); if `search_input` is set put the value in it;
   call `IntegrationsService.execute({ context: 'options', requireReadOnly: true, rowRef })` as the submitter (no elevated identity); take the items at
   `items_path`; the value is valid iff some item's `value_path` equals it (compared as strings, `String(v)`). The label is that item's `label_path`.
   Not found: field error `Not one of the available options`.
3. **Fail closed.** If the operation fails, times out, is rate limited, is not read-only, or its output cannot be read, the field is an error
   (`CheckFailure("Couldn't check this value")`), never accepted unverified. One exception that is not a loophole: in edit mode a value equal to the value
   already stored for this run/row, with its stored label, is kept without a call (the API may be down; the user did not change it).
4. **Large lists.** Without `search_input` the whole list is fetched once per distinct `(operation, rendered inputs)` and cached for the submission; at most
   `MAX_OPTION_ITEMS` (1000) items are read and a value missing from a truncated list is an error with the same fail-closed message, not "valid". With
   `search_input` there is one call per distinct value.
5. **Cost caps.** At most `MAX_OPTION_CALLS` (20) operation calls per submission (dedupe by operation+inputs+value; over the cap the remaining fields are
   errors, like `MAX_FUNCTION_CALLS`), at most 5 in flight, and every call counts against the existing integrations rate limit. **Correction after reading `integrations/rate-limit.ts`:** that limit is already per user, per operation, 60 per minute (not per workspace), so one user cannot starve another user's checks; calls in the validator are sequential (at most one in flight). All calls are
   logged in `integration_calls` by the existing path (scrubbed).
6. **The label snapshot** is stored next to the value, not in it, so rules, reports and downstream steps still see the plain value: the validation result
   gains `optionLabels: Record<path, string | string[]>` (path = the same error-path format; multiselect: labels in value order) and the run stores it in
   the run's form data under a reserved key `__labels`. Label text is trimmed, control characters removed, capped at 200 chars; it is data, never markup
   (the UI renders it as text). When a later edit changes the value, the label is replaced; when the field is cleared, dropped.
7. **Ownership.** Types (`optionLabels`, hook signature, reserved key) are additive and go with this PR's first consumer, unless L5's PR has them. No new
   error codes: field errors are ordinary `invalid_values` details.

## Not in this slice, and G2 server follow-up
G1 (link filters) is a separate CE-O7 part owned by L5 types/forms. G2 (`choice.archived`, #93) landed as types/forms/UI only: retired choices are hidden from new picks and stay valid for held values. The server does not know the stored value when a form is validated by the UI path, so the G3 server build PR must also enforce it (r93, R5): refuse a NEWLY chosen archived choice (a single or multi select field or column) unless it equals the value stored on THIS row/run, with a test; the `options_by` static map and column choices are otherwise already validated.

## Tests (failing first)
Integration (`forms_validate.int-spec.ts` style, with a fake read-only operation): offered value accepted + label stored; unoffered value rejected;
multiselect with one bad value rejected; operation down / timeout / 429 -> field error, not accepted; non-read-only operation -> refused; unchanged edit value
kept while the API is down; over-cap submission -> errors; value with quotes/newlines never changes the rendered request (bound input); label with control
characters/overlong is cleaned; calls appear in `integration_calls` with context `options`; another workspace's connector is not reachable.

## Built (review r69 requirements as tests, `forms_options_recheck.int-spec.ts`)
R1 client `__labels` dropped at start and snapshot written by the server only (`R1 and the run`); R2 per-user limit, another user unaffected (`R2`); R3 only a signed-in
submitter, workflow identity makes zero calls (`R3`); R4 label scrubbing (`R4`); R5 edit exception only for the pair stored on this run (`R5`); R6 `search_input` stays
one bound input (`R6`). Plus: offered/unoffered, multiselect, failure modes, non-read-only/unknown/foreign connector, dedupe, over-cap, call logging, and the G2 follow-up
(a newly chosen retired static choice is refused unless the stored row holds it, `retired static choices`).
