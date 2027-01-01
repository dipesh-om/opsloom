Code is the source of truth; details per feature are in `docs/reference/features/platform.md` and `docs/reference/features/testing.md`.

# Dev environment

How to run the monorepo locally: the plain Postgres 17 stack, the server, the two apps, the mock APIs, the demo seed, and a
headless browser on a machine without root.

## Tooling

- npm workspaces plus turbo. One lockfile at the root: run `npm install` from the repo root, never inside a workspace.
- Node 24 (LTS). The server and the package tests load TypeScript source directly (type stripping and
  `require(esm)`), so there is no build step for `packages/*`.
- The database is plain Postgres 17 plus Redis, started per worktree with `node scripts/stack.mjs up <name> <base>`; Mailpit is opt-in (`--with mail`, needed by invitation and SMTP tests) and `--with mocks` writes `MOCKS_URL`. Containers carry memory limits (db 2g, redis 256m, mailpit 128m)
  (needs Docker; `npm run db:start` wraps it). The Docker-free `scripts/db.mjs` runs migrations and pgTAP against any
  plain Postgres connection.

## Ports

| What | Default | Where it is set |
| --- | --- | --- |
| Builder | 3001 | `next dev` (`-p`); `NEXT_PUBLIC_BUILDER_URL`, server `BUILDER_URL` |
| Ops | 3002 | `next dev` (`-p`); `NEXT_PUBLIC_OPS_URL`, server `OPS_URL` |
| Platform server | 3003 | server `PORT`; `NEXT_PUBLIC_PLATFORM_URL`, server `PLATFORM_PUBLIC_URL` |
| Mock APIs | 3004 | `MOCKS_PORT` |
| Postgres (plain stack) | `<base>22` | `node scripts/stack.mjs up` (see [Plain stack](#plain-stack)) |
| Read replica (optional) | 55330 | `WB_REPLICA_PORT` in `scripts/db-replica.mjs` |

Those are the defaults for a single developer on a fresh machine. On a shared box another checkout or a long-running
instance usually owns them. Tests, the demo seeder and any track work must use their own ports and their own stack,
see [Per-track stacks](#per-track-stacks).

## First run

```bash
npm install
cp apps/server/.env.example apps/server/.env      # then fill INTERNAL_TOKEN_SECRET, OAUTH_STATE_SECRET (a different value), BETTER_AUTH_SECRET and AUTH_DB_URL
cp apps/builder/.env.example apps/builder/.env.local
cp apps/ops/.env.example apps/ops/.env.local
npm run db:reset:local                             # migrations + seed.sql (see Database)
npm run dev                                        # builder, ops and server through turbo
```

`npm run dev:builder`, `dev:ops` and `dev:server` start one. The server runs `nest start --watch`; with
`WORKER_MODE=all` (default) it also runs the job workers.

### Env files

| File | Variables |
| --- | --- |
| `.env` in `apps/server` (gitignored; read by `main.ts`, real environment variables win) | `PORT`, `LOG_LEVEL`, `WORKER_MODE`; `DATABASE_URL` (role `wb_service`), `DATABASE_URL_DDL` (direct, session mode), `DATABASE_URL_DIRECT` (superuser, codegen and tests only), optional `DATABASE_URL_READ`; `BETTER_AUTH_SECRET`, `AUTH_DB_URL` (role `wb_auth`), optional `AUTH_JWT_ISSUER`, `SMTP_URL`, `MAIL_FROM`, optional `MAIL_RESERVED_BRAND_TOKENS`; `REDIS_URL`; `STORAGE_BACKEND` and its settings; `INTERNAL_TOKEN_SECRET` (32+ characters, generate your own); `BUILDER_URL`, `OPS_URL`, `PLATFORM_PUBLIC_URL`; `QUEUE_DEPTH_PAUSE`, `DB_POOL_MAX`, `MAX_JOB_AGE`; `INTEGRATIONS_ALLOW_PRIVATE`; the `GOOGLE_*`, `HUBSPOT_*` and `STRIPE_*` lines in `.env.example` are commented out, are not read by `env.ts` and belong to dropped or planned connectors (Track H), so leave them unset |
| `.env.local` in `apps/builder` and `apps/ops` (gitignored) | `NEXT_PUBLIC_PLATFORM_URL`, `NEXT_PUBLIC_BUILDER_URL`, `NEXT_PUBLIC_OPS_URL`, `NEXT_PUBLIC_ADMIN_URL`; production only `NEXT_PUBLIC_COOKIE_DOMAIN`; ops and builder optional `NEXT_PUBLIC_QUERY_DEVTOOLS` |
| `.env.db`, `.env.seed` at the repo root (untracked) | read by the demo seeder and the e2e support code when the variable is not already set |
| `.env.test` in `apps/server` (untracked) | database and Better Auth settings for `npm run test:int`; `createTestApp` takes per-test overrides |

The apps hold no database credentials or server secrets; only the server reads them. `INTEGRATIONS_ALLOW_PRIVATE=true` lets the executor reach `http:` and
loopback targets (needed for the mocks) and must never be set in production. Full variable table with defaults:
`docs/reference/features/platform.md` ("Environment").

Locally the apps and the server listen on `127.0.0.1` only, so no other device on the network can reach them. The server
does this whenever `NODE_ENV` is set to `development` or `test`; `LISTEN_HOST` (an IP address, for example `0.0.0.0`)
overrides it, and with the seed users' published password that is only for a machine on a network you trust.

Cookies ignore ports, so one sign-in covers both apps. Use `127.0.0.1`, not `localhost`: the session cookie is host-scoped. Redirect URLs are set by the app environment (`BUILDER_URL`, `OPS_URL`).

If a Next dev server answers 404 for routes that exist right after a restart, Turbopack's persistent cache is stale:
stop it, delete `apps/<app>/.next/dev`, start again. Next 16 allows `next dev` and `next build` at the same time.

## Database

Docker-free runner (`scripts/db.mjs`, connection from `DB_URL`, default is `postgresql://wb_owner:wb_owner_local@127.0.0.1:55432/workflow_builder`, the `wb_owner` login on a plain Postgres 17 container):

```bash
node scripts/db.mjs migrate            # apply pending db/migrations/*.sql
node scripts/db.mjs test [file.sql]    # pgTAP suites (npm run test:db writes .test-results/pgtap.tap)
node scripts/db.mjs reset              # wipe app schemas incl. every data_<ws key>, re-run migrations and seed.sql
node scripts/db.mjs sql "<statement>"  # one statement, prints rows
npm run db:types                       # regenerate apps/server/src/db/schema.generated.ts (kysely-codegen)
```

`reset` refuses a non-local host and destroys all data: on a shared database run it only when your task says so.
`db:types` needs kysely-codegen (a dev dependency) and a reachable database; it reads `.env.stack`.

### What `seed.sql` creates

`db/seed.dev.sql` (local demo data and demo users; `db/seed.sql` is live-safe and empty) is the minimal seed every test relies on: the local `wb_service` password, 17 users
(`alice`, `bob`, `carol`, `dave`, `erin`, `frank`, `gita`, `hari`, `isha`, `jaya`, `kiran`, `leela`, `mohan`, `zed`, and the platform staff `pat`, `quinn`, `vera`, each
`<name>@example.com`, password `password123`), the main demo workspace (owner alice; its slug is whatever `db/seed.dev.sql` creates, the default of the scripts' `--workspace` flag) and `globex-test`
(owner zed, nobody else), system and demo roles, members, the `hubs` and `cities` attributes, quotas and the
`data_<ws key>` schemas. Magic-link and invitation emails land in the stack's Mailpit (`MAILPIT_URL` in `.env.stack`). These credentials are for local
stacks only: a stack anyone else can reach is started with `--no-dev-seed` (see [Skipping the dev seed](#skipping-the-dev-seed)).

### ES256 signing key (Better Auth)

The server accepts only ES256 access tokens from its own Better Auth (`/v1/auth/*`), verified against the keys in the
`identity.jwks` table with `iss` equal to `AUTH_JWT_ISSUER` (default `PLATFORM_PUBLIC_URL/v1/auth`). The key is created
once per database with `IDENTITY_KEY_INIT=true` (see [identity.md](../architecture/deep-dives/identity.md)); without a key every `/v1` call is `503 not_ready`.

### Optional read replica

`npm run db:replica:up` starts a streaming replica (docker compose, see `dev/replica/README.md`) and prints a
`DATABASE_URL_READ`; `db:replica:down` removes it. Set the URL on the server to exercise `withTenantRead` and the
`x-wb-min-lsn` flow. A primary without a replication entry in `pg_hba.conf` cannot be streamed from.

## Mock APIs

`npm run mocks` runs `scripts/mocks/server.mjs` (plain `node:http`) on `MOCKS_PORT` (default 3004) and prints
`MOCKS_URL=http://127.0.0.1:<port>`. It answers only with `ENABLE_MOCK_APIS=true`; otherwise every request is `404`.
Routes are modules under `scripts/mocks/routes/` (pincode, DL and PAN verification, vendors, ERP, feeds, hooks, Inflow
sources, an echo route and more), loaded in filename order. Control endpoints for tests: `GET /health`,
`GET`/`DELETE /__mock/requests` (recorded calls), `POST`/`DELETE /__mock/faults` (answer the next N calls with a
status or drop the socket), `POST`/`GET`/`DELETE /__mock/effects` (idempotent side effects for retry tests). The seeded
connector base URL comes from `MOCKS_URL` when set. A server calling the mocks needs `INTEGRATIONS_ALLOW_PRIVATE=true`.

## Plain stack

`scripts/stack.mjs` gives a worktree its own Postgres 17, Redis and Mailpit in three containers (design:
the internal design notes §14). It is the only local stack; the Supabase CLI stack
and its `track-db` wrapper were removed on 2026-10-04.

```bash
node scripts/stack.mjs up <name> <base>      # <name> = worktree name, <base> = port base 554-579
node scripts/stack.mjs status <name>         # state, health and RAM per container
node scripts/stack.mjs env <name>            # where .env.stack is and which variables it holds (never values)
node scripts/stack.mjs reset <name> <base>   # down, then up: fresh volume, bootstrap and migrations reloaded
node scripts/stack.mjs reset <name> <base> --no-dev-seed   # the same without db/seed.dev.sql (a stack others can reach)
node scripts/stack.mjs down <name>           # removes this project's containers and volumes, by compose project
```


- **Containers** (`dev/stack/compose.yml`, compose project `wbs-<name>`): `db` is `wb-postgres-dev:17`, built by `up` from
  `dev/stack/Dockerfile` (`postgres:17` plus pgTAP; `max_locks_per_transaction=256`, `fsync=off`, set in compose `command:`, dev
  only), `redis` is `redis:7` with AOF `everysec` and `noeviction`, and `mailpit` is the identity mailer's SMTP sink. Queues are the
  outbox and jobs runner on Redis/BullMQ and schedules run app-side, so the database needs no queue or cron extension. There is no fake-gcs in the stack: file
  storage is a local directory (`STORAGE_DIR`, `.stack-storage/`, git-ignored). No pooler, no replica.
- **Ports**, all on 127.0.0.1 and inside the base: `<base>01` builder, `02` ops, `03` API, `04` mocks, `22` Postgres,
  `79` Redis. They are never 3001-3004. The API is on 127.0.0.1 because a stack's server runs with `NODE_ENV=development`
  (see `LISTEN_HOST` under [Env files](#env-files)).
- **What `up` loads**, once per volume (a `wb_stack.loaded` marker (its own schema, so schema lint ignores it) skips a second load): `db/bootstrap.sql` (roles `wb_owner`, `wb_app`, `wb_ddl`, `wb_service`, `wb_auth`, schemas), then every
  `db/migrations/*.sql` through `scripts/db.mjs migrate` (`0001_baseline.sql` first), then `db/seed.sql` and `db/seed.dev.sql`
  (not with `--no-dev-seed`).
- **`.env.stack`** (repo root, git-ignored, mode 600; never print or commit it): `STACK_PROJECT`, `STACK_BASE`,
  `STACK_PG_PASSWORD`, `DATABASE_URL` (the server's login `wb_service`; a superuser URL would fail every worker write, because `private.is_member` accepts a worker only for `session_user = 'wb_service'`), `DATABASE_URL_DIRECT` (superuser `postgres`, tests and tooling only), `DATABASE_URL_DDL`, `PLATFORM_PUBLIC_URL`, `INTEGRATIONS_ALLOW_PRIVATE`, `MAIL_FROM`, `INTERNAL_TOKEN_SECRET`, `BETTER_AUTH_SECRET`, `AUTH_DB_URL`, `SMTP_URL`, `SMTP_ALLOW_PLAINTEXT`, `MAILPIT_URL` (the stack runs Mailpit), `PGHOST`,
  `PGPORT`, `PGUSER`, `PGPASSWORD`, `PGDATABASE`, `REDIS_URL`, `STORAGE_DIR`, `PORT` (API), `BUILDER_PORT`, `OPS_PORT`,
  `MOCKS_PORT`, and `STACK_DEV_SEED=off` on a stack started with `--no-dev-seed`. The password is generated on the first `up` and kept while `.env.stack` exists.
- **pgTAP**: `create extension pgtap` works in the image; the extension is not pre-created. Run suites with `psql` from
  `DATABASE_URL_DIRECT` (or the `PG*` variables).
- **Guards.** `<name>` must be this worktree's directory name, so `down` and `reset` cannot touch another worktree's stack. The project prefix is `wbs-` so it never matches a `track-db` stack (`wb-<name>`). `down` also removes `.stack-storage/`. Bases are not pre-checked: `<base>22` clashes with a running `track-db` stack and `<base>79` with `scripts/redis.mjs`, so use a base no other stack uses.
- **Differences from §14.2.** Redis has no `--maxmemory`. `SECRETS_KEK` is not written (no consumer yet). `reset` recreates the volume. The `wb-postgres-dev:17` tag is shared by all worktrees on the machine.
- **Docker.** The script uses `docker`, or `sudo -n docker` when the daemon is not reachable; `DOCKER` overrides.

### Skipping the dev seed

`db/seed.dev.sql` gives every seed user (`<name>@example.com`) the password `password123`, which is published in this
repository. That is what local and CI stacks need, because the e2e and integration tests sign in as those users, so it stays
the default. A stack that anyone else can reach (a demo or a test server behind a public address) must not have those
logins: start or reset it with `--no-dev-seed`.

```bash
node scripts/stack.mjs up <name> <base> --no-dev-seed      # bootstrap, migrations and db/seed.sql; no seed users, no acme or globex-test
node scripts/stack.mjs reset <name> <base>                 # keeps --no-dev-seed: .env.stack records STACK_DEV_SEED=off
node scripts/stack.mjs reset <name> <base> --dev-seed      # back to the default: the seed users load again
```

- `db/seed.sql` (live-safe) still loads. Nothing else is seeded: create the workspace and its first user yourself (for example through the app's own sign-up or a seeder of your own).
- The setting sticks: `up` writes `STACK_DEV_SEED=off` into `.env.stack`, and `reset` without either flag keeps it, as it keeps the `--with` services. `--dev-seed` turns it back on.
- The flag applies when the SQL loads. On a stack that is already loaded, `up --no-dev-seed` only records the setting and says so; the users go on the next `reset`.
- `--no-dev-seed` cannot be combined with `--tier t1` or `--tier t2`: those snapshots are built on a stack with the dev seed, so they hold the seed users. A stack recorded as `STACK_DEV_SEED=off` refuses a t1/t2 restore unless you pass `--dev-seed`.
- There is no automatic switch for internet-facing stacks: the stack binds only to 127.0.0.1, and whether a proxy in front of it makes it public is not something the script can see. Pass the flag once on such a stack; `reset` keeps it from then on.

### Measured (2026-10-04, one machine)

| Per stack | Supabase CLI (`wb-v3-pb`, idle; removed 2026-10-04) | Plain stack (`wb-v3-ps`, after migrations and seed, idle) |
| --- | --- | --- |
| Containers | 15 | 2 |
| RAM (`docker stats`, working set) | about 2075 MiB | about 40 MiB (db 36, redis 4) |
| Cold start (image cached, empty volume) | not measured | 6.5 s containers healthy, 6.1 s for 16 migrations and seed: 12.9 s |
| First start (image build) | n/a | about 28 s extra, once per box |

The plain-stack RAM is the idle working set; Postgres grows with its shared buffers and the test load, so budget a few
hundred MiB per active stack. The figures are one run each.

## Per-track stacks

Parallel work (several checkouts, or an agent beside a human) must not share one running server and apps. Give each
stack its own ports and, where it writes data, its own database:

```bash
# server on its own port; point CORS and links at your own app ports
cd apps/server && PORT=<server-port> BUILDER_URL=http://127.0.0.1:<builder-port> OPS_URL=http://127.0.0.1:<ops-port> \
  PLATFORM_PUBLIC_URL=http://127.0.0.1:<server-port> npm run dev
cd apps/builder && NEXT_PUBLIC_PLATFORM_URL=http://127.0.0.1:<server-port> \
  NEXT_PUBLIC_BUILDER_URL=http://127.0.0.1:<builder-port> NEXT_PUBLIC_OPS_URL=http://127.0.0.1:<ops-port> \
  npx next dev -H 127.0.0.1 -p <builder-port>
cd apps/ops && NEXT_PUBLIC_PLATFORM_URL=http://127.0.0.1:<server-port> \
  NEXT_PUBLIC_BUILDER_URL=http://127.0.0.1:<builder-port> NEXT_PUBLIC_OPS_URL=http://127.0.0.1:<ops-port> \
  npx next dev -H 127.0.0.1 -p <ops-port>
MOCKS_PORT=<mocks-port> ENABLE_MOCK_APIS=true npm run mocks
```

Process environment overrides `.env.local`. Password sign-in works on any port; magic links and invitation redirects
only work for allow-listed URLs. Tests take their ports from `PORT`, `PLATFORM_URL`, `BUILDER_URL`, `OPS_URL` and
`MOCKS_URL`. Never run `reset`, the seeder or the integration suite against a database another person is using. Stop
only the processes you started, by process id; never match by name.

## Redis

Redis is for BullMQ and the socket.io adapter. It is required: BullMQ is the only queue transport, so the server
fails at startup without `REDIS_URL`, and `/health/ready` checks Redis.

- **Env (server).** `REDIS_URL` (`redis://` or `rediss://`), `REDIS_PASSWORD` (only when the URL has no password) and
  `REDIS_TLS_CA` (CA as PEM text or base64 PEM; implies TLS). `common/redis/redis.config.ts` turns them into ioredis
  options with `maxRetriesPerRequest: null`, which BullMQ requires.
- **Server requirements.** `maxmemory-policy noeviction` (BullMQ warns on anything else, and eviction corrupts queue
  state). AOF is optional: the outbox is the truth. Every queue uses the `{wb}` prefix, so all its keys share one hash
  slot and a later move to cluster mode needs no migration.
- **Redis on its own.** `node scripts/redis.mjs up|down|status <port-base>` runs `redis:7` as `wb-<worktree>-redis` on
  `127.0.0.1:<base>79` with AOF `everysec` and `noeviction`, and prints the `REDIS_URL`. It only touches containers it
  labelled itself. Set `DOCKER="sudo -n docker"` where the Docker group is not available.
- **Test.** `REDIS_URL=redis://127.0.0.1:<base>79 npm run -w @wb/server test:int -- redis_bullmq` (skipped when unset).
  It uses its own uniquely named queue and never flushes the instance.

## Headless browser (Playwright) without root

Playwright's Chromium needs shared libraries (NSS, ATK, GBM, X11 bits) that may be missing on a VM, and
`npx playwright install-deps` needs root. Unpack the Ubuntu packages into a private folder instead.

1. Install the browser binaries (no root, they go to `~/.cache/ms-playwright`): `npx playwright install chromium`.
2. Find the missing libraries:

   ```bash
   ldd ~/.cache/ms-playwright/chromium_headless_shell-*/chrome-headless-shell-linux64/chrome-headless-shell | grep "not found"
   ```

3. Download the packages that provide them (apt downloads without root) and unpack them into `libroot/`:

   ```bash
   mkdir -p ~/pw-libs/debs && cd ~/pw-libs/debs
   apt-get download libnss3 libnspr4 libatk1.0-0t64 libatk-bridge2.0-0t64 libatspi2.0-0t64 libgbm1 \
     libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libxrender1 libxi6 libxkbcommon0 libasound2t64 \
     libwayland-server0
   for f in *.deb; do dpkg-deb -x "$f" ~/pw-libs/libroot; done
   ```

   (Names are for Ubuntu 24.04; drop the `t64` suffix on older releases. Repeat step 2 with `LD_LIBRARY_PATH` set until
   nothing is "not found".)

4. Run the suites against your own running apps and server:

   ```bash
   export LD_LIBRARY_PATH=~/pw-libs/libroot/usr/lib/x86_64-linux-gnu
   BUILDER_URL=http://127.0.0.1:<builder-port> OPS_URL=http://127.0.0.1:<ops-port> \
     PLATFORM_URL=http://127.0.0.1:<server-port> npm run test:e2e
   ```

Suites live in `scripts/e2e/tests/<tag>/<slug>.e2e.ts` (see [testing.md](../testing/platform-test-layers.md)). The config runs one worker in the
`Asia/Kolkata` time zone with the `en-US` locale. Failure screenshots and traces go to `.test-results/e2e-artifacts/`
(gitignored). Wait for `networkidle` before screenshots (dev mode compiles routes on first hit) and use `127.0.0.1`
URLs.
