# Operations

How the platform is built, released, watched and recovered on a single deployment VM. For running the stack on a laptop, see
[run-the-stack-locally.md](../guides/run-the-stack-locally.md).

These pages name files under `ops/` (service units, alert rules, backup scripts). They belong to the maintainers' own servers and are
not part of the public repository: read the pages for the shape and the settings, and write the files for your own setup.

| Page | What it covers |
| --- | --- |
| [deploy-and-release.md](deploy-and-release.md) | the VM layout, the release build (`WB_RELEASE_BUILD=1`, the `NEXT_PUBLIC_*_URL` variables), release steps |
| [backups-and-restore.md](backups-and-restore.md) | the nightly `pg_dump` timer, its checks, restore into a scratch database |
| [monitoring-and-alerts.md](monitoring-and-alerts.md) | `/health`, `/health/ready`, `/metrics` and each Prometheus alert with what to do |
| [disk-and-health.md](disk-and-health.md) | the data directories and the weekly Postgres health report |
| [runbooks/](runbooks/README.md) | one-off procedures |

Reference pages for single topics:

- [local-kek.md](local-kek.md): the local key-encryption key;
- [sensitive-backfill.md](sensitive-backfill.md): sealing an existing plain column into the vault (`sensitive.backfill`);
- [security-headers.md](security-headers.md): response security headers and what the front proxy owns;
- [cloud-sql-baseline.md](cloud-sql-baseline.md): running the baseline on a managed Postgres;
- performance reports: [perf/explain-1m.md](perf/explain-1m.md), [perf/ddl-online-1m.md](perf/ddl-online-1m.md).
