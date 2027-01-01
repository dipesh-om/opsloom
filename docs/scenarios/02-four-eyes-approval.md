# Scenario 2: four-eyes approval

The person who completes a work order may not be the person who invoices it. This story shows how the Sample Ops `invoice` transition enforces that.

Background: [workflows and transitions](../concepts/workflows-and-transitions.md), [access and masking](../concepts/access-and-masking.md).

## The rule

`invoice` runs from `done` to `invoiced`, for the `finance` role, with `fourEyes.notActorOf: complete`. The role list does not include `supervisor`, so a supervisor cannot invoice (the supervisor holds `manage_members`, `monitor_runs` and `unmask_data`, not an invoice grant).

Open the [workflow diagram](diagrams/02-four-eyes-workflow.html).

## How it is checked

The check is in `workflow-access.service.ts` lines 221-242. It reads the latest `run_history` row whose `transition_key` is the `notActorOf` value (`complete`) and compares actors:

- no such row: 403 `four_eyes`, "has not been performed yet";
- the same actor: 403 `four_eyes`;
- a different actor: allowed;
- a null (system) actor counts as someone else.

An owner skips only the role and condition checks (lines 184-193). Four-eyes still applies to owners.

The access stage runs only for `user` triggers (`stages/access.stage.ts` lines 10-32), so system triggers are not subject to it.

## Where the user sees it

Open the [sequence diagram](diagrams/02-four-eyes-sequence.html).

- My tasks: `pipeline.available` calls `mayFire` and `transitionAccess` for each transition (`pipeline.service.ts` lines 686-696). `TasksService.myTasks` leaves out runs with no available transitions (`tasks.service.ts` lines 83-111 and 216-224; route in `tasks.controller.ts` lines 25-31). The person who completed the order therefore does not see it as an invoice task.
- Firing directly: the call is refused with 403 `four_eyes` and the run is unchanged. The sample `invoice_needs_second_approver` expects `committed: false`.

## Things to know

- Nothing is notified when the check refuses. We found no notification on that path.
- A `done` order waiting for a second person has no timer, so it is absent from the run SLA view.
- If the completer is also the only `finance` user, the order cannot be invoiced until another finance user exists. That follows from the rule above; the package does not add a workaround.

- Who can reach the check. The row-scope check on a row-bound run (`workflow-access.service.ts` lines 172-178) comes before four-eyes and needs the `edit` action on `work_orders`. In the package as it stands, `finance` holds `view` only there, so a person with only the `finance` role is refused with 403 `row_scope` before four-eyes is looked at. Roles combine, so a person who holds `technician` and `finance` reaches the check, and four-eyes is what refuses them if they completed the order. The package's own journey test notes the same: the four-eyes branch is not reachable with the package alone. Giving `finance` the `edit` action on `work_orders` makes the rule the live control; this story does not change the package.

Back to [scenarios](README.md).
