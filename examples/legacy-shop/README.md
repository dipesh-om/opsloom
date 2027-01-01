# legacy-shop

A tiny, generic, made-up legacy database (customers, orders, order status history) and three migration steps for it. It is the worked
example for `@wb/migrate-kit` and the data of its end-to-end test. Nothing in it comes from a real system.

- `schema.sql`: the legacy tables.
- `generate.ts`: `createLegacyShop` makes a throwaway database with a **read-only** account (the kit refuses a source it could write to),
  `editLegacyShop` applies day two (10 customers edited, 2 deleted, 3 orders moved to `review`), `dropLegacyShop` removes it.
- `steps.ts`: `buildSteps({ workflowId, counts })` returns the steps `customers`, `orders` (each order is put into the workflow state its
  status names) and `history`, each with a count check. A legacy row that is gone is marked `legacy_deleted` in the target.

The target needs `customers` (name, email), `orders` (ref, total, customer_ref, a status column bound to the order workflow with states
`draft`, `review`, `done`) and `order_status_history` (order_ref, status) tables, each with a `legacy_deleted` checkbox, and a migration API
key. The config names where the secrets live, never their values:

```json
{
  "target": { "url": "https://staging.example.test", "apiKeyEnv": "MIG_KEY", "workspaceId": "<workspace id>", "tables": { "customers": "<id>", "orders": "<id>", "order_status_history": "<id>" } },
  "sources": { "legacy": { "kind": "postgres", "urlEnv": "MIG_LEGACY_URL" } },
  "control": { "urlEnv": "MIG_CONTROL_URL" },
  "steps": "./steps-module.ts",
  "concurrency": 2
}
```

`migrate run` also needs `MIG_HASH_KEY`, a per-environment secret of exactly 64 hex characters (32 random bytes as hex, no newline; the
row hash key), from the secret store; a dry run works without it. A key in any other form is refused (`hash_key_invalid`, exit 3).

Run the end to end with `npm run test:migrate-kit:e2e` (it needs the local stack: `node scripts/stack.mjs up <name> <base>`). It also runs in the
nightly workflow and, as an int spec, in the pull-request int shards.
