# Opsloom

Build the internal tools your operations run on: tables, workflows, forms and access rules, on your own Postgres.

Opsloom has two apps on one platform service:

- **The builder**, where you design: tables, the workflow a record moves through, the forms people fill in, who may see and do what, and the connections to other systems.
- **The ops panel**, where people work: lists, records, their tasks, approvals, comments and files.

Publish a change in the builder and it is live in the ops panel. Your data stays in real Postgres tables, not in blobs of JSON.

![Work orders in the ops panel, grouped by priority](docs/assets/shots/ops-grid.png)

## Try it

You need [Node](https://nodejs.org) 24 or newer and Docker, on macOS or Linux. This starts a local copy with a made-up field service company in it.

```bash
git clone https://github.com/dipesh-om/opsloom.git && cd opsloom
npm ci

# Postgres and Redis in Docker, plus the sample company (about a minute after the first image download)
node scripts/snapshot.mjs build t1 --base 577

# settings: the server gets the ones the step above wrote, the apps use their examples
cp .env.stack apps/server/.env
cat >> apps/server/.env <<'ENV'
PORT=3003
PLATFORM_PUBLIC_URL=http://127.0.0.1:3003
BUILDER_URL=http://127.0.0.1:3001
OPS_URL=http://127.0.0.1:3002
ADMIN_URL=http://127.0.0.1:3005
ENV
for app in builder ops admin; do cp apps/$app/.env.example apps/$app/.env.local; done

npm run dev
```

Open the **ops panel** at http://127.0.0.1:3002 and sign in as `owner@sample-ops.example.test` with the password `password123`. The same sign-in works in the **builder** at http://127.0.0.1:3001. Use `127.0.0.1`, not `localhost`.

To see what other people see, sign in as `dispatcher@`, `technician@`, `supervisor@` or `finance@sample-ops.example.test`, with the same password.

Things to try: open a work order and press **Assign**, then open **Workflows** in the builder and look at the steps you just moved it through.

When you are done, stop `npm run dev` and remove the containers and their data:

```bash
node scripts/stack.mjs down "$(basename "$PWD")" 577
```

These accounts and passwords are public. Use this setup on your own machine only.

## What you can build

| | |
| --- | --- |
| **Your data** | [Tables and typed columns](docs/concepts/tables-and-columns.md) that are real Postgres tables, with links between them, and [reports](docs/concepts/reports.md) built in the background. |
| **Your process** | [Workflows](docs/concepts/workflows-and-transitions.md) with checks, timers, approvals and actions. Each step is one database transaction: it happens completely or not at all. |
| **Your screens** | [Forms](docs/concepts/forms.md) with conditional fields that the server checks again, and record pages with comments, files and history. |
| **Your rules** | [Rules](docs/concepts/rules.md) for calculated and checked values, and sandboxed [functions](docs/concepts/functions.md) when you need code. |
| **Who sees what** | [Roles, limits by row and hidden fields](docs/concepts/access-and-masking.md). Each [workspace](docs/concepts/workspaces-and-tenancy.md) is kept apart from the others by the service and by the database. |
| **Your other systems** | [Connectors, imports and webhooks](docs/concepts/connectors-and-inflow.md), and a double-entry [ledger with payments](docs/concepts/ledger-and-payments.md). |
| **Safe changes** | A workspace [described in files](docs/concepts/config-as-code.md), which you review, test and apply to each [environment](docs/concepts/environments.md) with the `wb` command. |

| A record | A workflow in the builder |
| --- | --- |
| ![One work order with its details and activity](docs/assets/shots/ops-record.png) | ![The work order workflow on the builder canvas](docs/assets/shots/builder-canvas.png) |

## How it works

```mermaid
flowchart LR
  builder["Builder<br/>Next.js"] --> server
  ops["Ops panel<br/>Next.js"] --> server
  wb["wb command line"] --> server
  server["Platform service<br/>NestJS API and workers"] --> pg[("Postgres 17<br/>all data")]
  server --> redis[("Redis<br/>queues, live updates")]
  server <--> ext["Your other systems"]
```

Everything goes through the platform service, which holds the business logic. Postgres holds the data and enforces the wall between workspaces. There is no other database and no hosted service to sign up for.

| Folder | What is in it |
| --- | --- |
| `apps/` | `builder`, `ops`, `admin` (the console for whoever runs the platform), `server` and `docs` |
| `packages/` | shared code: types, rules, forms, the design system and the `wb` command line |
| `examples/` | the sample company, [Sample Ops](examples/sample-ops/README.md), and a small migration example |

Read more in the [system overview](docs/architecture/deep-dives/overview.md).

## Documentation

- **Start here:** [install from scratch](docs/getting-started/install.md), [your first workspace](docs/getting-started/first-workspace.md), [your first workflow](docs/getting-started/first-workflow.md)
- **Worked examples:** [scenarios](docs/scenarios/README.md), from a field service visit to a payment
- **How-tos:** [guides](docs/guides/README.md)
- **Look something up:** [reference](docs/reference/README.md) for the API, the command line and the file formats
- **Run it for real:** [operations](docs/operations/README.md) for deployment, backups and monitoring
- **Understand it:** [concepts](docs/concepts/README.md) and [architecture](docs/architecture/README.md)

## Contributing

Bug reports, ideas and pull requests are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md). Please report a security problem privately, as [SECURITY.md](SECURITY.md) describes. Changes are listed in the [CHANGELOG](CHANGELOG.md).

## License

Apache License 2.0. See the `LICENSE` file at the repository root.
