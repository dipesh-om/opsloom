# Scenario 3: lead intake

A visitor fills in a web form. The form's server posts the enquiry to the platform. A `leads` row appears once, even if the post is repeated or the same lead is sent again with new details.

Background: [connectors and inflow](../concepts/connectors-and-inflow.md), [tables and columns](../concepts/tables-and-columns.md), [inflow reference](../reference/features/inflow.md).

All data in this story is fictional.

## The story

A small field-service company has a contact form on its site. Each submission is a JSON body with a `lead_ref` the site generates, a `name`, a `region` and an `enquiry`. The platform receives it at `POST /v1/inflow/webhooks/<syncId>`. The sender proves who it is by signing the raw bytes. The platform maps the JSON to columns and writes the row. If the same body arrives twice, nothing changes. If the same `lead_ref` arrives with different details, the row is updated.

## How the platform does it

Open the [data flow diagram](diagrams/03-lead-intake-dataflow.html). It follows one post from the form to the `leads` table, and shows that the CSV import (`site_import`) shares the same mapper. Solid arrows are the path every lead takes. Dashed arrows are things that can happen but do not for `leads`.

Open the [sequence diagram](diagrams/03-lead-intake-sequence.html). It lists the calls in order: signature check, receipt, the upsert key check, mapping and the per-row write, and the 202 answer. Read it for what is refused and when.

In short:

- The route is public and takes the raw body. The signature is `x-wb-signature: sha256=<hex>`, an HMAC over the raw bytes. The other accepted form is an `x-wb-secret` header, checked against a bcrypt hash.
- A receipt is stored per body hash. A byte-identical body is dropped before any work, and a signed call ignores `Idempotency-Key`.
- The sync must be `mode: incremental` with `onDelete: keep`, and its upsert key column must be unique with a ready index. Otherwise the call is refused.
- Each row is written in its own savepoint. A bad row is counted in `failed` and the rest commit.
- The answer is 202 with `{inserted, updated, unchanged, failed}`. A replay returns 202 with zeros.

## The config

The table. `lead_ref` is the column the sync keys on, so it is `required` and `unique`.

<!-- snippet: examples/sample-ops/tables/leads/table.yaml#L15-L20 -->
```yaml
  - key: lead_ref
    label: Lead reference
    position: 1
    required: true
    type: text
    unique: true
```

The inflow connection is a plain `webhook` connector with no config.

<!-- snippet: examples/sample-ops/inflows/lead_intake/connection.yaml#L1-L3 -->
```yaml
connector: webhook
name: Lead intake
config: {}
```

The sync. `trigger: webhook`, `upsertKey: lead_ref`, `mode: incremental` and `onDelete: keep` are the parts the server checks.

<!-- snippet: examples/sample-ops/inflows/lead_intake/sync.yaml#L1-L16 -->
```yaml
key: lead_intake
name: Lead intake
table: leads
stream: payload
params: {}
filters: null
trigger: webhook
scheduleCron: null
upsertKey: lead_ref
mode: incremental
cursorField: null
onDelete: keep
enabled: true
asOf: null
requireApproval: false
webhookSignature: null
```

The mapping reads each column from the body with a JSON path.

<!-- snippet: examples/sample-ops/inflows/lead_intake/mapping.yaml#L1-L9 -->
```yaml
mapping:
  - column: enquiry
    source: $.enquiry
  - column: lead_ref
    source: $.lead_ref
  - column: name
    source: $.name
  - column: region
    source: $.region
```

The diagrams cite the existing `site_import` files and platform code, not these new files. A diagram can only cite paths that exist at the revision it is stamped against, and these files are added in the same change as the diagrams.

## Things to know

- **The package applies the sync without a secret.** Until a person with `manage_inflow` calls `POST /v1/inflow/syncs/:id/webhook-secret`, every delivery is refused. The call returns `{secret, url}` once. The T1 and T2 builders do not mint one, so a fresh stack refuses leads until someone does.
- **No workflow starts.** A new row calls the row-create hook, but the hook starts a run only when a workflow is bound `on_create` to the table. `leads` has none, so a lead is only a row. Qualifying it, assigning it, or turning it into a work order is not in this package.
- **Two layers of dedupe.** The receipt catches an identical body. `lead_ref` catches the same lead sent again with changes, and turns it into an update. A site that sends a different `lead_ref` each time gets a new row each time.
- **A missing `lead_ref` fails the row.** The key is read after mapping with `String(value)`. A null, missing or blank `lead_ref` fails that row with "Upsert key is empty", counted in `failed`, and the other rows still commit.
- **Bad rows do not fail the call.** The answer is still 202, with the bad rows counted in `failed`. A sender that only checks the status code will not notice.
- **`site_import` is a different path.** It is a manual CSV run in chunks. It shares the mapping code, not the webhook receiver, the receipt table or the signature check.
- **Not drawn:** rate limits, quotas, the 250-record cap, and the CSV chunk worker.
- **Not verified here:** the page was written from the code and the loader tests. No live stack was called.

## Try it on a T1 stack

Do this on your own local stack, not a shared environment.

1. Apply the package (`wb plan`, then `wb apply`; see the [CLI reference](../reference/cli.md)).
2. Find the sync id for `lead_intake` and mint a secret with `POST /v1/inflow/syncs/<id>/webhook-secret`. Keep the secret; it is shown once.
3. Sign a body: `sha256=` followed by the hex HMAC-SHA256 of the raw bytes with that secret. Send it as `x-wb-signature`.
4. Post `{"lead_ref":"LEAD-1001","name":"Asha Verma","region":"north","enquiry":"Pump check"}` to `/v1/inflow/webhooks/<id>`. Expect 202 with `inserted: 1`.
5. Post the same bytes again. Expect 202 with zeros.
6. Change `enquiry` and post again with the same `lead_ref`. Expect `updated: 1`.

## Related

- [Connectors and inflow](../concepts/connectors-and-inflow.md)
- [Tables and columns](../concepts/tables-and-columns.md)
- [Config as code](../concepts/config-as-code.md)
- [Inflow reference](../reference/features/inflow.md)
- [All diagrams](diagrams/index.html)

Back to [scenarios](README.md).
