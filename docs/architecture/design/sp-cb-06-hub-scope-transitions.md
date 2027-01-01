# SP-CB-06: hub-scope transitions stronger than row scope (design note, for review before any build)

Status: built (SP-CB-06, this branch). Review of #358 confirmed the assumed meaning and that the owner is not exempt (fail closed). Opus review (access/auth) required before merge.

## What main does today
`WorkflowAccessService.transitionAccess` (`apps/server/src/modules/access/workflow-access.service.ts`) checks, in order: (1) table `view` then `edit` on the row (row scope: the OR of the member's role scopes), (2) the transition's `allowed_roles`, (3) the transition `condition` (JSONLogic over `row`, `run`, `actor`), (4) assignee, (5) four-eyes.

- A hub limit on a transition is expressible today as a `condition` such as `row.hub.code in actor.attributes.hubs`; it is ANDed with the row scope, so a broad row scope from another role does not widen it.
- Owner bypasses (2)-(3) (tested: "owner bypasses role and condition"), so an owner is never held to the hub condition.
- Non-user triggers (workflow, inflow, system) bypass (1)-(5) by design (Task 12 decision).
- Nothing marks a hub limit as mandatory: it is one condition among others, and it is lost if an editor with design rights rewrites the condition.

## Assumed meaning of "stronger than row scope"
A transition can carry a hub scope that is enforced as its own check, is not replaced by a broader row scope from any role, and cannot be removed by editing the free-form condition.

## Proposed build (fail-closed defaults)
1. A transition field `hubScope` (JSONLogic over `row` and `actor`, same compiler subset as row scopes), stored with the transition, copied by drafts, exported/imported by the config format. Schema change goes into `db/migrations/0001_baseline.sql` via `db-baseline.mjs`, no new migration file.
2. `transitionAccess` evaluates it as step 1b, after the row scope, with its own code `transition_hub_scope`; it is NOT bypassed by owner or admin (fail closed: widening who may fire is the weakening direction; owners keep the escape of editing the transition in a draft and publishing).
3. Non-user triggers stay exempt (as for every other check), but a user "fire by hand" of a waiting automatic transition is checked.
4. Listing paths (tasks, "available transitions") hide a transition whose hub scope fails, using the same evaluator.
5. Setting or clearing `hubScope` needs the publish permission and is audited; rule 7 (no widening a role beyond the editor's own) applies.

## Tests (failing first)
Hub-scoped actor with a second role granting all-hub edit: refused on another hub's row, allowed on own hub; owner refused on another hub; condition rewritten to `true` does not lift it; draft copy keeps it; export/import round trip; unit tests for the evaluator on the shared scope cases.

## Questions for the coordinator
1. Is the assumed meaning right, or is the row about reads (hub scope on the task list) or about the role-OR of scopes?
2. Should owner be exempt? Default taken here: no.
