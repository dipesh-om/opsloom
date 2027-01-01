# Scenario 7: scheduled jobs

## The story

Sample Ops wants its dispatchers to start every weekday with a digest of the work orders that need attention. The `work_order` workflow declares a schedule invoker, `daily_digest`, with the cron `0 8 * * 1-5`. Nobody clicks anything: at 08:00 on a weekday the platform queues an `invoke` job for it.

Most mornings the job succeeds. Sometimes it does not, for example when an upstream the digest depends on is down. The platform retries the job with a growing, jittered delay. If the attempts run out, the job is dead-lettered, the `WbDeadJobs` alert fires, and an operator in the platform console reads the error and either replays the dead letter or discards it with a reason. Either way the next 08:00 slot is already scheduled: the schedule does not depend on how the last run ended.

One caution about the example. `daily_digest` has no `fanOut` block, so in Sample Ops the tick starts a run directly. The fan-out path (one job per matching row, in chunks) is a platform feature you opt into in the invoker config; the diagram marks it as conditional.

## How the platform does it

- [Sequence: the daily digest schedule](diagrams/07-scheduled-jobs-sequence.html). Read it left to right: saving the invoker computes the first fire time, the database scan turns a due time into a job, and a second job recomputes the next time. The dashed fan-out step only happens when the invoker carries `config.fanOut`. The last four messages are the failure branch: dead letter, metric, alert, replay.
- [Lifecycle: a job in the ledger](diagrams/07-scheduled-jobs-lifecycle.html). It shows the `status` values a job row can hold (`pending`, `failed`, `done`, `dead`) and the in-flight phase between attempts. A failed job always returns through a real retry transition; a dead job leaves only by an operator replay.

Both diagrams carry source links on each element. What they do not cover is listed in their "Not drawn or not traced" cards.

## The config

The invoker is the only schedule-specific piece of config. It sits in the workflow package next to the transitions it feeds. The cron is five fields, evaluated in the platform's schedule time zone (IST); six-field and `@alias` forms are refused when the invoker is saved.

<!-- snippet: examples/sample-ops/workflows/work_order/workflow.yaml#L89-L95 -->
```yaml
invokers:
  - config:
      cron: 0 8 * * 1-5
    enabled: true
    key: daily_digest
    kind: schedule
    mode: start
```

Retry timing and the dead-letter alert are platform settings, not workspace config: see `ops/prometheus/alerts.yml` and [Monitoring and alerts](../operations/monitoring-and-alerts.md#wbdeadjobs).

## Try it

1. Start a T1 stack and apply Sample Ops as in [Your first workspace](../getting-started/first-workspace.md).

   ```
   node scripts/stack.mjs up sched-stack 554 --tier t1
   ```

2. Open the `work_order` workflow in the app and find the `daily_digest` invoker. It is enabled with the cron `0 8 * * 1-5`.
3. Change the cron to a valid five-field value such as `*/5 * * * *`, save, and note that the next run time is recomputed on save. Then try `0 8 * * * *` (six fields): the save is refused with a `validation_failed` error on `config.cron`.
4. Wait for the next tick and open the jobs list. You should see an `invoke` job reach `done`, and an `invoker.reschedule` job that sets the following run time.
5. To see the failure branch, make the digest's start fail (for example by disabling what it needs), let the job exhaust its attempts, and open the platform console, Jobs, filtered to dead. The `WbDeadJobs` alert needs a Prometheus scrape of the server's `/metrics` route, which a plain T1 stack does not run, so expect the console state but not the alert.
6. Replay the dead letter from the console. The job goes back to `pending` and is re-sent. Restore the cron to `0 8 * * 1-5` when you are done.

## Related

- [Workflows and transitions](../concepts/workflows-and-transitions.md)
- [Monitoring and alerts](../operations/monitoring-and-alerts.md)
- [Run the stack locally](../guides/run-the-stack-locally.md)
- [Your first workspace](../getting-started/first-workspace.md)
