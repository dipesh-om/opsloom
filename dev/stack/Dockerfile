# wb-postgres-dev:17 (Supabase reduction §14.2): postgres:17 plus pgTAP. No pgmq, no pg_cron. Contrib extensions (pg_trgm, pgcrypto, citext) ship with postgres.
FROM postgres:17-bookworm

# pgmq and pg_cron are purged (human decision 2026-10-04): queues are the outbox/jobs runner, scheduling is app-side. Only pgTAP is installed from apt.
RUN apt-get update && apt-get install -y --no-install-recommends postgresql-17-pgtap && rm -rf /var/lib/apt/lists/*

LABEL wb.purpose="dev-and-test-only (fsync off, pgTAP); never run this image as the live database"
# No CMD override: the dev flags (fsync=off, locks) live in compose.yml `command:`, so the image cannot carry them to another use.
