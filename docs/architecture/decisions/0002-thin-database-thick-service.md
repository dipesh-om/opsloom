# 0002. Thin database, thick service

Status: accepted

## Decision

Thin database, thick service: Postgres keeps schema, constraints, FKs, the RLS tenant wall, small invariant triggers and the sealed secrets table; all business logic is TypeScript in `apps/server` (D2, D7, D15). Supabase (pg_cron, pgmq, Vault and the rest) was removed 2026-10-04: queues are `queue_outbox` + BullMQ, schedules run app-side, secrets are sealed by the server's `SecretBox`; RLS and the invariant triggers stay.

## Reason

Logic in TypeScript is testable, versioned and reviewable; the database enforces only what must hold even if the service is wrong. The v2 engine lived in SQL; moving it out made the pipeline testable.
