# Scenario 1: field-service work order

A dispatcher creates a work order, a technician carries it out, and finance invoices it. This story follows one order through the Sample Ops workflow in `examples/sample-ops/workflows/work_order/workflow.yaml` and shows what the engine does at each step.

Background: [workflows and transitions](../concepts/workflows-and-transitions.md).

## The pieces

Open the [architecture diagram](diagrams/01-work-order-architecture.html). The order is a row in the `work_orders` table. A workflow binding (`on_create`, status column `status`) starts a run when the row is inserted (`apps/server/src/modules/engine/` row-create hook, `row-create.hook.ts` lines 55-76). The completion form is `forms/complete_work.yaml`, which has a single field, `labour_hours`. The `sla_breaches` report counts orders by the calculated `sla_band` column.

## The lifecycle

Open the [lifecycle diagram](diagrams/01-work-order-lifecycle.html).

| Transition | From | To | Who |
|---|---|---|---|
| `assign` | open | assigned | dispatcher |
| `start` | assigned | in_progress | technician |
| `complete` | in_progress | done | technician |
| `invoice` | done | invoiced | finance (see the four-eyes story for what this needs on `work_orders`) |

`open` is the initial state and `invoiced` is final. When a transition lands on a final state, the run status becomes `completed` (`run-move.ts` line 127).

`complete` uses the `complete_work` form and a blocking check, `hours_ok`, which calls the `hours_plausible` function. The sample `complete_needs_signature` sends 30 hours and expects the transition not to commit. Its name mentions a signature, and so does the form description, but the form has no signature field. The check that refuses is the hours check.

## Firing a transition

Open the [sequence diagram](diagrams/01-work-order-fire-transition.html), which follows `assign`.

1. `POST /runs/:runId/transitions/assign` reaches the transitions controller (`transitions.controller.ts` lines 43-55), then the engine service (`engine.service.ts` lines 87-89), then `PipelineService.fire` (`pipeline.service.ts` lines 235-239).
2. The pipeline loads the run, checks read access, confirms the run is running, and confirms the transition is available (`pipeline.service.ts` 352-361).
3. `mayFire` refuses a `user` trigger only for `system_only` transitions (`may-fire.ts` lines 28-46).
4. The access stage checks role and conditions, then the input stage, then the check and transform stages (`pipeline.service.ts` 433-456).
5. `commitStage` writes everything in one transaction (`stages/commit.stage.ts` lines 94-106). `applyMove` updates `workflow_runs` and inserts a `run_history` row, then runs hooks in `order`: 10 cancels timers, 20 writes the outbox, 30 schedules timers (`run-move.ts` lines 123-172).
6. After commit, `#afterCommit` sends notifications and runs automatic transitions (`pipeline.service.ts` lines 308-317).

`fire-transition.handler.ts` is not on this path. It serves the fallback and timer triggers, and the Sample Ops work order declares neither.

## The SLA clock

Entering `assigned` schedules a timer, `sla_chase`, for 480 business minutes (`timers/timers.service.ts` lines 96-104 and 23-55). When it fires, the timer handler notifies the `supervisor` role and writes a `timer` history row (`timers/timer.handler.ts` lines 198-223). Leaving `assigned` cancels it.

Two separate things are called SLA here:

- the `sla_chase` timer, which notifies;
- the `sla_breaches` report, which counts orders by the `sla_band` column, calculated from `labour_hours`. It does not read timers.

`RunSlaService.list` is a third, read-only view: it classifies running runs that have a pending or enqueued timer as breached, at risk or ok (`run-sla.service.ts` lines 55-80).

`done` has no timer, so an order waiting there is not in that view.

## Open questions

- The `assign` emitter is a `notify` whose config holds `title`, `body` and `to` (kind `role`, value `technician`), which is what the notify handler requires (`notify.handler.ts` lines 62-69). We have not run the delivery, so treat it as unverified.

Next: [four-eyes approval](02-four-eyes-approval.md).
