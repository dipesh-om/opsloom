Code is the source of truth; details per feature are in `docs/reference/features/engine.md`.

# Workflow engine

The engine is TypeScript inside the NestJS service (`apps/server/src/modules/engine/`). It moves runs through versioned
state machines in one commit transaction per move, and turns everything a move must cause (webhooks, notifications, row
writes, connector calls, starting other runs) into rows in a transactional outbox. A job runner executes those rows
afterwards. Reference for every limit, error code and endpoint is in `docs/reference/features/engine.md`; definitions and
publishing are in `docs/reference/features/workflows.md`. Decision log: [architecture decisions](../decisions/README.md).

## Why a TypeScript engine, why one commit

v2 ran the engine as Postgres functions. v3 moves it into the service for three reasons.

- **Pipeline stages call out.** Pre-calls hit connectors, transforms run Functions, checks may call rules. None of that
  belongs in a database transaction. The pipeline therefore reads without locks (stages 1 to 4b), then takes locks and
  writes in one short transaction (stage 5).
- **Tenant wall stays in the database.** Every query still runs through `withTenant` (or `withWorker` for jobs), so RLS
  applies to engine reads and writes exactly as to API calls. See [tenancy-and-access.md](tenancy-and-access.md).
- **One writer for rows.** A bound row is written through `RowWriter` (origin `workflow`), so validation, history, unique
  keys and row events behave as for any other writer. The engine never writes `rows` tables directly.

## Module layout

`EngineModule` exports `EngineService` (`startRun`, `fire`, `available`) and nothing else; other modules cannot reach its
internals (lint zone in `apps/server/eslint.config.mjs`). It composes four modules:

| Module | Owns |
| --- | --- |
| `EngineCoreModule` | definitions, graph repo, validation, publish, bindings, `EngineJobRunner`, event and job ledger |
| `PipelineModule` | the pipeline and its stages, run start, `RunMove`, run access, read models (My tasks, Recent runs) |
| `AutomationModule` | outbox, job handlers, invokers, webhook invoker, row-event consumer |
| `TimersModule` | state timers, business hours, `timer` job handler |

Run move hooks run in a fixed order inside `applyMove` (`apps/server/src/modules/engine/pipeline/run-move.ts`): timers cancel (10), outbox (20), timers
schedule (30). Cancel runs first so a timer of the state being left never fires after the move. Late-bound ports
(`RUN_SUMMARY`, `AVAILABLE_TRANSITIONS`, `RUN_READ_ACCESS`, `ROW_CREATE_HOOK`) break import cycles with tables, access and
forms; `EngineModule.onModuleInit` binds them.

## The transition pipeline

`apps/server/src/modules/engine/pipeline/pipeline.service.ts` fires one transition for any trigger: `user`, `automatic`, `effect`, `signal`, `timer`,
`fallback`. A pre-stage rule (`apps/server/src/modules/engine/pipeline/may-fire.ts`) lets non-user triggers fire only what they were granted.

```mermaid
flowchart LR
  A[1 access] --> B[2 input] --> C[3 checks pre] --> D[4 pre-calls] --> E[3 checks post] --> F[4b transforms] --> G[5 commit]
```

| Step | Reads or writes | Why it sits here |
| --- | --- | --- |
| 1 access (`apps/server/src/modules/engine/pipeline/stages/access.stage.ts`, users only) | roles, assignee, four-eyes, row scope, access condition | cheapest and most security-relevant; refuse before any outbound call |
| 2 input (`apps/server/src/modules/engine/pipeline/stages/input.stage.ts`) | validates against the pinned form or input schema, splits values by mapping | later stages need typed values |
| 3 checks, pre pass (`apps/server/src/modules/engine/pipeline/stages/checks.stage.ts`) | named checks that do not read `calls.` | fail before spending a connector call |
| 4 pre-calls (`apps/server/src/modules/engine/pipeline/stages/pre-calls.stage.ts`) | read-only connector calls as the workflow identity, reused within `max_age_minutes`, 10 s each | checks and transforms can use `calls.*` |
| 3 checks, post pass | checks that read `calls.` | |
| 4b transforms (`apps/server/src/modules/engine/pipeline/stages/transforms.stage.ts`) | pure Functions producing derived values | after checks so a refused move costs no Function runs |
| 5 commit (`apps/server/src/modules/engine/pipeline/stages/commit.stage.ts`) | one transaction | the only stage that locks and writes |

The step log in a result shows seven entries (access, input, checks twice, pre_calls, transforms, commit). `dryRun` stops
after transforms, returns the plan and ignores `Idempotency-Key`.

**Commit order and why.** First `IdempotencyService.bind` of the request key (so a replay returns the stored result before
any lock). For job callers the `jobs` row is locked first, then table advisory locks sorted by table id, then rows sorted
by id, then run rows. One global lock order is what prevents deadlocks between concurrent moves. The commit then compares
what stages 1 to 4b `seen` with the locked state; any difference raises `RowChanged` and `fire` re-runs the stages once
(a second one is `409 row_changed`). Optimistic stages plus a locked comparison keep long outbound calls out of the
transaction without losing correctness. The bound row is written, commit effects are evaluated over the locked data,
and `applyMove` increments `lock_version`, writes `run_history` and runs the hooks.

**Deadline.** Stages 1 to 4b share a 20 s budget (`PIPELINE_DEADLINE_MS`); past it `504 pipeline_timeout` is returned and
nothing is committed. Pre-calls are aborted; transforms are not (the Function keeps running after the 504).

**Failures of non-user triggers** (`checks_failed`, `precheck_failed`, `function_*`) apply the transition's
`on_precheck_failure` (notify roles, or fire a fallback transition as a `fire_transition` job keyed with `lock_version` so a
stale fallback is ignored), but only when the failure is permanent or it is the last attempt.

## Emitters, targets and idempotency

`apps/server/src/modules/engine/automation/outbox.ts` (hook order 20) converts each move into `events` and `jobs` rows in the move's own transaction. This
is the transactional outbox: a side effect exists if and only if the move committed, and nothing is lost if the process
dies right after.

- Fire order: `state_exit`, `transition`, `state_enter`, then `run_completed` or `run_failed`; within a hook by `position`.
- Targets: `webhook`, `notify`, `create_row`, `update_row`, `connector`, `event`, `invoker`.
- Every emission has a deterministic key: `<event_id>:<target>`, or `<event_id>:<invoker_id>` for `invoke` jobs. The unique
  `(workspace_id, idempotency_key)` on `jobs` makes re-delivery and replays harmless.
- A connector emitter renders its inputs at commit time (`inputsSnapshot`, capped at 256 KiB) so a later definition edit
  never changes a queued call.
- An event whose payload does not match its event type is written as a `dead` job with `type_mismatch`, visible in the
  ledger, instead of being dropped.

Idempotency layers, from the outside in: `Idempotency-Key` on interactive start and fire (`request_idempotency`, bound first
in the transaction); `jobs.idempotency_key` for engine jobs; `jobs.result.runId` so a replayed job-driven start or fire
returns the same run; `<event_id>:webhook` sent to the receiver as its `Idempotency-Key`; `wh:<invokerId>:<key>` for the
webhook invoker.

## Invokers

An invoker is not versioned (it targets the workflow's live version) and is how things start or signal runs.

| Kind | Source |
| --- | --- |
| row created, row updated, Inflow event, event | `RowEventsConsumer` subscribes to `row.created`, `row.updated`, `rows.upserted` on the EventBus |
| schedule | the app-side scheduler (S1/S2) enqueues a tick keyed `sched:<invoker>:<minute>` |
| webhook | public `POST /v1/invokers/:id/webhook`, 202, `x-invoker-secret` |
| `event` / `invoker` emitter targets | `invoke` jobs from the outbox |
| table bindings `on_create` / `on_condition` | inside the insert transaction via `ROW_CREATE_HOOK`, or through row events |

Modes are `start`, `signal` (fires `signal_transition_key` on the run found by `correlationPath`) and
`create_row_and_start`. A refused start (access, checks, `run_exists`, depth) completes the job with a `refused` result and
writes a `start_refused` event; retrying cannot change the answer.

**Webhook rate limit.** The per-invoker bucket takes a token before the bcrypt comparison and gives it back on a correct
secret, so only failed attempts count against it; a workspace delivery bucket caps accepted calls. Reason: forged calls must
not lock out the real sender (human decision of 2026-10-01 in
the human decision log (internal)). The Inflow
webhook has its own, different limits; see [inflow.md](inflow.md).

## EventBus

`apps/server/src/modules/jobs/event-bus.ts` is the in-process fan-out for `wb_events`. The engine registers
`engine.initiators`; other modules register theirs. Reasons for the design: modules subscribe in their own `onModuleInit`
so none depends on another's merge or boot order, and each listener runs once per message `idempotencyKey` in
`event_deliveries`, under its own savepoint, so one failing listener neither blocks nor re-runs the others. A listener that
keeps failing is dead-lettered alone, naming its subscriber, so it can be replayed alone (procedure in
`docs/reference/features/platform.md`).

## Jobs

Engine job kinds on `wb_jobs`: `invoke`, `webhook`, `notify`, `create_row`, `update_row`, `connector`, `fire_transition`,
`timer`. The dead-letter queue is `wb_dlq`. `public.jobs` is the source of truth; the queue message is only the wake-up.
`EngineJobRunner` (`apps/server/src/modules/engine/jobs/engine-job-runner.ts`) consumes it; `JobsRunner`
(`apps/server/src/modules/jobs/jobs.runner.ts`) does ledger bookkeeping.

**Three phases for anything that calls out** (`apps/server/src/modules/jobs/three-phase.ts`): prepare (transaction: lock the
job row, decide, mark `in_flight`, store `request_hash`), perform (no transaction, aborted at 55 s), finish (transaction,
fenced on phase and attempt so a stale worker cannot overwrite a newer one). The reason is the same as the pipeline's: never
hold a database transaction open across a network call, yet stay correct under crashes and redelivery.

**The unknown-outcome rule decides redelivery.** A redelivered `in_flight` job performs again only if its operation is
idempotent and its request hash is unchanged. If not, the job goes to `reconcile` (a person or the reconcile job resolves
it) rather than risk doing a side effect twice. `private.reconcile_jobs()` runs from the `wb_maintenance` cron every 5
minutes. Retries use full-jitter backoff (base 5 s, cap 1 h) with `Retry-After` as a floor; default 10 attempts; a job
older than the max age dies with `max_age`. Pauses (`RetryLaterError`, open circuit breaker) re-send without spending an
attempt. Manual retry is `POST /v1/jobs/:id/retry`. The state diagram lives in `docs/reference/features/engine.md`.

## Loop guard

Three independent limits stop runaway behaviour:

- **Automatic transitions**: at most 25 hops per run and 250 per call (`apps/server/src/modules/engine/pipeline/automatic.ts`); the next hop fails the run
  through `failLoopedRun` with a history note.
- **Chains of runs**: every event and job carries a depth (`max(run.depth, job.depth) + 1`); an invoke past
  `max_invoke_depth` is refused.
- **Self-triggering**: `matchRowEvent` skips workflow W for row events caused by W's own runs.

## Timers

`state_timers` define actions (`fire_transition`, `notify`, `escalate`) and `run_timers` are the instances. Entering a state
schedules, leaving cancels (hook order above). The `wb_due_timers` cron (every minute) enqueues each due timer once with key
`timer:<id>`; the `timer` job re-checks that the run is still in the state, else the timer settles as `cancelled`.
Escalations are materialised at publish time. Business hours use the workspace timezone and `businessHours` setting.
Timers are rows plus a cron rather than delayed messages so they can be cancelled and queried.

## Hand-firing an automatic transition

Human decision of 2026-10-01 (see
the human decision log (internal)): a person with
the transition's normal access fires an `is_automatic` transition now, skipping only the wait; all conditions and checks
still apply. With the publish right on the workflow (`force: {reason}`) they may also override failing `block` checks,
audited as `run.hand_fire`. The decision wrote "manage on the workflow"; the code maps that to the publish right because
there is no per-workflow manage level. The access condition, roles, four-eyes, row scope, input validation, locks and
idempotency are never bypassed. Details in `docs/reference/features/engine.md`.

## Rules engine: built, side by side until the Inflow check

The rules engine (spec the internal design notes, plan
the internal design notes, reference `docs/reference/features/rules.md`) is built and merged.
`@wb/logic` is a separate package (`packages/logic`): an exact-decimal JSONLogic superset with two modes (legacy: the old
forgiving meaning; strict: errors for named rules and calculated columns) and an evaluator-only entry, `@wb/logic/eval`.
What the engine does with it, and why:

- **Conditions run on `@wb/logic` legacy mode (Task 66, report approved 2026-10-03).** `@wb/forms/logic` now evaluates through
  `@wb/logic` legacy mode, and so do workflow conditions, checks and templates. The old evaluator (`logic-v1.ts`) has been retired. Reason: exact decimals
  change some answers (`0.1 + 0.2` is `0.3`), so the switch waited for a compatibility report the human approved as a whole.
- **Inflow filters are the exception.** Inflow mapping still evaluates filters with `json-logic-js` (the `inflow` dialect of
  `common/logic/legacy.ts`) until the D4 `--db` compatibility check (the compatibility report script has been retired) has run and the
  filters that would change are rewritten (decision of 2026-10-02).
- **Engine integration is built** (spec section 7.3): rule checks in stage 3, a pre-call `pass` rule, rule transforms
  (stage 4b), `{expr}` values and conditions in commit effects, rule calls from start and invoker conditions of row-event automation.
  Access conditions cannot call named rules (validation refuses `rule` and `param` there), so editing a rule never changes
  who may do what. A rule that errors blocks a check, fails a pre-call, or rolls back the transition with 422 `rule_error`.
  Details in `docs/reference/features/rules.md` ("Workflows").

## Where to read next

- Run lifecycle, errors, data model, extension recipes: `docs/reference/features/engine.md`.
- Connector calls: [integrations.md](integrations.md). Pinned forms: [forms.md](forms.md).
