# Deploy and release

The platform is one NestJS service (`apps/server`) and three Next.js apps (`apps/builder`, `apps/ops`, `apps/admin`), backed by
Postgres 17 and Redis. This page covers what a release build needs and the shape of the deployment VM. It does not name hosts:
use your own. The files it names under `ops/` are not part of the public repository ([Operations](README.md)).

## What runs where

One VM runs everything, behind a front proxy that you provide.

| Part | How it runs | Listens on |
| --- | --- | --- |
| Postgres 17 | systemd unit `ops/postgres/wb-postgres-live.service` (container `wb-postgres-live`, volume `wb-postgres-live-data`) | loopback `127.0.0.1:5440` |
| Redis 7.4 | systemd unit `ops/redis/wb-redis-live.service` (container `wb-redis-live`, volume `wb-redis-live-data`, `noeviction`) | loopback `127.0.0.1:6390` |
| Server | `npm run build -w @wb/server` then `node dist/main.js` (`npm start`) | `PORT` (the env example uses 3003), on every address: see the note below |
| builder, ops, admin | `next build` then `next start -H 127.0.0.1 -p ${PORT}` | loopback; defaults 3001, 3002, 3005 |
| Nightly backup | systemd user timer `ops/backup/wb-db-backup.timer` | n/a, see [backups-and-restore.md](backups-and-restore.md) |

The database and Redis passwords live in root-only env files (`/etc/wb/postgres.env`, `/etc/wb/redis.env`, mode 600) that the
units read; they are never on a command line. Data directories: [disk-and-health.md](disk-and-health.md). Server secrets and
the local key-encryption key: [local-kek.md](local-kek.md).

The server binds every address when `NODE_ENV=production` (and when `NODE_ENV` is not set at all), so production needs no
setting for it. `LISTEN_HOST` (an IP address) narrows it, for example `LISTEN_HOST=127.0.0.1` when the proxy runs on the same VM.
A server with `NODE_ENV=development` or `test` binds `127.0.0.1` unless `LISTEN_HOST` says otherwise: one that another
machine must reach directly needs `LISTEN_HOST=0.0.0.0`.

The front proxy is yours to set up, and three things are required of it:

- It terminates TLS and owns HSTS; the apps never set it ([security-headers.md](security-headers.md)).
- It must append the real client address to `x-forwarded-for`, and the apps must be reachable only through it. The API's
  `IDENTITY_TRUSTED_PROXIES` must list the apps' address (comment in `apps/builder/next.config.ts`; see
  [identity](../architecture/deep-dives/identity.md)).
- It routes each public origin to the matching loopback port above.

## Release build

The `NEXT_PUBLIC_*` variables are inlined into the browser bundles at build time, so they must be right when you build, not when
you start. Each is read in code as shown in the last column:

| Variable | Used for | Local default | Read in |
| --- | --- | --- | --- |
| `NEXT_PUBLIC_PLATFORM_URL` | the API origin the browser calls, and the target of the apps' `/api/auth/*` rewrite | `http://127.0.0.1:3003` (in the apps' `next.config.ts`; `packages/core/src/platform/url.ts` has no default and throws when it is unset) | `packages/core/src/platform/url.ts`, `apps/builder/next.config.ts`, `apps/ops/next.config.ts` |
| `NEXT_PUBLIC_BUILDER_URL` | links into the builder app | `http://127.0.0.1:3001` | `packages/core/src/urls.ts` |
| `NEXT_PUBLIC_OPS_URL` | links into the ops app | `http://127.0.0.1:3002` | `packages/core/src/urls.ts` |
| `NEXT_PUBLIC_ADMIN_URL` | links into the admin console; empty in production when unset | `http://127.0.0.1:3005` (not in production) | `packages/core/src/urls.ts` |
| `NEXT_PUBLIC_COOKIE_DOMAIN` | optional shared cookie domain (`.example.com` in the env examples) | unset | `packages/core/src/platform/bg-cookie.ts`, `packages/core/src/server/auth-routes.ts` |

Set `WB_RELEASE_BUILD=1` when building for a server. During `next build`, each app's `next.config.ts` then calls
`requirePublicUrls`, which fails the build if any of `NEXT_PUBLIC_PLATFORM_URL`, `NEXT_PUBLIC_BUILDER_URL`,
`NEXT_PUBLIC_OPS_URL` or `NEXT_PUBLIC_ADMIN_URL` is unset, not a URL, or points at this machine (`localhost`, `*.localhost`, `127.0.0.0/8`,
`::1` and its IPv4-mapped form, `0.0.0.0`). Without `WB_RELEASE_BUILD=1`, check builds and a plain `npm run build` are untouched, and so is `next typegen`.
All five variables and `WB_RELEASE_BUILD` are listed in `turbo.json` so that turbo passes them through and re-keys its cache on them.

```bash
# fictional origins; use your own
export NEXT_PUBLIC_PLATFORM_URL=https://api.example.com
export NEXT_PUBLIC_BUILDER_URL=https://builder.example.com
export NEXT_PUBLIC_OPS_URL=https://ops.example.com
export NEXT_PUBLIC_ADMIN_URL=https://admin.example.com
WB_RELEASE_BUILD=1 npm run build
```

`CSP_ENFORCE=true` at build time turns the apps' Content-Security-Policy from report-only to enforced; the server reads it at
start (`packages/core/src/security-headers.ts`, [security-headers.md](security-headers.md)).

## Release steps

1. Merge to `main` through a pull request; CI must be green.
2. Build with the release variables above (`WB_RELEASE_BUILD=1 npm run build`).
3. Apply pending migrations with `node scripts/db.mjs migrate` (`DB_URL` is the `wb_owner` login of the target). On an empty
   database use `node scripts/db.mjs baseline <db>@<host>:<port>` instead. `reset` is refused on non-local hosts
   ([run-the-stack-locally.md](../guides/run-the-stack-locally.md#database)).
4. Check the server's database URLs use `wb_service` and `wb_auth`, never `wb_owner` (which is for step 3 only): the security-definer functions assume the server does not connect as the schema owner ([access.md](../reference/features/access.md)), so a server that connects as `wb_owner` breaks them, and `wb_owner` also bypasses row-level security. Check each of these variables in the server's environment:
   - `DATABASE_URL`: the `wb_service` login.
   - `DATABASE_URL_READ` (when set): every URL in the list is a `wb_service` login.
   - `AUTH_DB_URL` (when set): the `wb_auth` login.
   - `DATABASE_URL_DDL`: required outside dev and test (the server refuses to start without it); the `wb_service` login in **session mode**, never the transaction pooler.
   - `DATABASE_URL_DIRECT`: the `wb_service` login in session mode, or unset; never an owner or superuser credential. It is only for the outbox relay's `LISTEN` (`outbox-relay.ts`; unset, the relay polls without the wake-up), and in dev and test the DDL pool falls back to it. The dev and test stacks set it to a superuser, so a value copied from a dev env file is the usual mistake.
   - The owner credential goes only to the re-wrap tool, as `REWRAP_DATABASE_URL`, never into the server's environment.
5. Restart the server and the apps, then probe `GET /health/ready` ([monitoring-and-alerts.md](monitoring-and-alerts.md#health-endpoints)).

One-off cutover procedures are in [runbooks/README.md](runbooks/README.md).

## Deployment role

`WB_DEPLOYMENT_ROLE` (`dev`, `staging` or `production`; unset is `dev`) is served without a sign-in at `GET /v1/platform/deployment` as `{ "role": "..." }` (60 requests a minute per client address, then 429). Any other value stops the server at boot. `migrate-kit` writes only when the role is exactly `staging`: it must treat every other answer, an error and an unreachable server as do-not-write. Set `production` on the production server and `staging` on a staging server.
