# Monitoring and alerts

The platform service exposes liveness, readiness and Prometheus metrics. `ops/prometheus/alerts.yml` holds the alerting rules
(one group, `wb-platform`) and every rule's `runbook_url` points at its section below. Feature-level detail on the same
signals is in [the platform feature doc](../reference/features/platform.md#health-and-metrics-srcmoduleshealth-tasks-12-13e).

## Health endpoints

Both are public and live in `apps/server/src/modules/health/health.controller.ts`.

| Endpoint | Meaning | Failure |
| --- | --- | --- |
| `GET /health` | liveness: the process is up; returns `{"status":"ok"}` | none |
| `GET /health/ready` | readiness: the database answers `select 1` through the service's own pool and Redis answers a `PING` | HTTP 503, error code `not_ready`, with `details {db, redis}` each `ok` or `down` |

Readiness is bounded by one 3-second deadline shared by both checks, so a hung dependency cannot hang the probe.

## Metrics

`GET /metrics` is public and returns the Prometheus text format (version 0.0.4), outside `/v1`. Restrict it to the scrape
network in production: `wb_break_glass_active` is a platform-wide count. The database-derived gauges are collected at most once
every 5 seconds, so scraping cannot hammer the database. No metric carries a workspace id or slug.

The series defined in `apps/server/src/modules/health/metrics.service.ts` (besides the default process metrics):

| Metric | Labels | What |
| --- | --- | --- |
| `wb_http_requests_total` | `method`, `route`, `status` | HTTP responses (`route` is the route pattern, never the raw path) |
| `wb_http_request_duration_seconds` | `method`, `route` | request duration histogram |
| `wb_jobs_total` | `queue`, `kind`, `outcome` | job deliveries; `outcome` is `done`, `retry` or `dead` |
| `wb_job_on_dead_failed_total` | `queue` | dead-lettered jobs whose `onDead` handler failed in every attempt |
| `wb_queue_backpressure_total` | `producer` | producer calls paused by `QUEUE_DEPTH_PAUSE` |
| `wb_queue_depth` | `queue` | live outbox messages (pending or dispatched) per queue |
| `wb_queue_paused_workspaces` | `queue` | workspaces whose depth is above `QUEUE_DEPTH_PAUSE` |
| `wb_db_reads_total` | `target`, `reason` | read routing decisions (replica or primary) |
| `wb_db_read_retries_total` | none | replica reads retried once on the primary |
| `wb_db_replica_lag_seconds` | `replica` | each replica's last measured lag |
| `wb_db_replica_in_rotation` | `replica` | 1 when a replica is eligible for reads, 0 when out of rotation |

The alerts below also use `wb_cron_failures_total{job}`, `wb_break_glass_active` and `wb_db_role_drift_workspaces`; their
definitions are in the same module and in [the platform feature doc](../reference/features/platform.md#platform-alerts-track-x-opsprometheusalertsyml).

## Alerts

Each rule below is quoted from `ops/prometheus/alerts.yml`. Anything that the console can fix is fixed in the platform console.

### WbQueueDepthPause

- Expression: `max(wb_queue_paused_workspaces) > 0`, for 10 minutes, severity `warning`.
- Meaning: a workspace's queued work has been above `QUEUE_DEPTH_PAUSE` for 10 minutes. The producers of that workspace
  (Inflow pages, CSV chunks, bulk writes, fan-out) back off with `RetryLaterError(30)` until the workers drain the backlog.
- Do: check `wb_queue_depth` per queue and whether the workers are running and keeping up; the pause lifts by itself when the
  depth falls back to the limit. Mechanism and limits: [backpressure](../reference/features/platform.md#backpressure).

### WbDeadJobs

- Expression: `sum(increase(wb_jobs_total{outcome="dead"}[1h])) > 0`, for 5 minutes, severity `warning`.
- Meaning: a job exhausted its attempts and went to a dead-letter queue within the last hour.
- Do: in the platform console open Jobs and filter to dead, read the error code, then retry, replay the dead letter, or
  discard it with a reason.

### WbCronFailed

- Expression: `max by (job) (increase(wb_cron_failures_total[15m])) > 0`, severity `warning`.
- Meaning: a scheduled job of ours (`wb_*`) failed in the last 15 minutes; the `job` label names it.
- Do: the platform console's System page shows each job's last run and status. Read the database log for the job's error (the
  console never shows the run message), fix the cause; the next scheduled run clears the signal.

### WbDbRoleDrift

- Expression: `max(wb_db_role_drift_workspaces) > 0`, for 15 minutes, severity `warning`.
- Meaning: the hourly check found workspaces whose per-workspace database role is missing, has stray grants or lacks grants.
  The metric is a count only.
- Do: in the platform console open DB roles, filter to unhealthy, read the problems, and run resync (or recreate-role for a missing
  role). Both are audited and need a reason.

### WbConfigDrift

- Expression: `max(wb_config_drift_workspaces) > 0`, for 15 minutes, severity `warning`.
- Meaning: the hourly check found a locked workspace whose configuration differs from the hashes its last deploy recorded. Only locked
  workspaces with at least one deployment are checked; an edit made while the lock was open (a break-glass unlock, or a direct write)
  is drift. The metric is a count only. A workspace whose check could not run also counts.
- Do: run `wb status` against the workspace (or `GET /v1/workspaces/:ws/config/status`) to list the object ids, then revert the edit
  or deploy it from the package; the next apply records new hashes and the next tick clears the count. If the check itself failed,
  look in the server logs for `config drift check of ... failed`. No value of an edit is ever listed. Detail:
  [platform.md](../reference/features/platform.md#wbconfigdrift).

### WbBreakGlassActive

- Expression: `max(wb_break_glass_active) > 0`, for 5 minutes, severity `info`.
- Meaning: somebody holds break-glass access to a workspace. Informational; every use is audited.
- Do: in the platform console open Access grants, confirm each grant has a ticket and that its workspace was notified, and
  revoke grants that are no longer needed. Grants expire by themselves.

## Not alerted

The nightly backup runs as a systemd user unit, which `node_exporter` does not see, so a failed backup raises no alert. Check
the journal as described in [backups-and-restore.md](backups-and-restore.md).
