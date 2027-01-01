# Workflows and transitions

## What it is

A workflow is a state machine for a row. A transition moves the row, and the run that tracks it, from one state to another.

Each transition runs as one atomic transaction. Either everything in it happens or nothing does.

## How it works

The diagram has three lanes: start, move and jobs.

[Open the diagram](diagrams/workflows-and-transitions.html)

1. A trigger starts the transition. A trigger can be a user, a signal, a timer, a fallback, an automatic step or an effect.
2. The server asks whether that trigger may fire this transition. A user cannot fire a system-only transition. A signal, timer or fallback may fire only the one transition it was granted.
3. For a user trigger, the access stage checks roles, condition, scope, assignee and four-eyes. An automatic trigger checks only the transition's `condition`, over the row and run with the system as the actor (no roles, no attributes, no creator): a false condition skips that candidate and the engine tries the next automatic transition out of the state, so a condition chooses between automatic steps. Other triggers skip the stage, because mayFire decides those.
4. The server validates the input and runs the checks, calls and transforms.
5. It locks the row and writes the row and its effects.
6. It moves the run to the new state and records the history.
7. Emitters queue events and jobs in the same transaction. A queued job runs later, once.
8. After the commit, automatic transitions can follow as further moves.

A scheduled fan-out also queues work. It queues one job per row.

### Commit effects and `for_each`

A transition can carry up to 10 commit effects. Each one writes one row: `create_row` inserts it, `update_row` changes it, and `fire_transition` runs a system-only transition on it. A `for_each` effect runs one inner effect (`create_row` or `fire_transition`) once for every item of a list that a function of the transition returned. The whole loop sits in the same transaction as the rest of the transition, and counts as one of its 10 effects. Each item still gets its own row history and row event.

This one creates a row per item:

```yaml
commitEffects:
  - key: add_conditions
    kind: for_each
    over: transforms.conditions.items     # a list in a transform's output
    effect:
      kind: create_row
      table: conditions
      values:
        title: '{{item.title}}'
        agreement: '{{row.id}}'
```

This one runs a system-only transition on the row of each item, and skips the items that are refused:

```yaml
commitEffects:
  - key: replace_old_rows
    kind: for_each
    over: transforms.plan.old_rows
    max: 50
    onItemFailure: skip                   # abort (default) | skip
    effect:
      kind: fire_transition
      table: schedule_rows
      target: { id: '{{item.id}}' }       # the row with this id
      transitionKey: replace_system       # must be system-only
      input: { note: '{{item.note}}' }    # checked against the fired transition's input
```

- **Cap and budget.** A transition covers at most 100 items in total (`FOR_EACH_MAX`). The count spans every `for_each` it sets off: its own, those in the transitions it fires and those in the on_create workflows of the rows it creates. Over the cap, the step is refused before any row is locked, with `for_each_too_many`. A step at the cap commits within the 20 second deadline. Each item also gets its own budget of 10 effects for what it sets off.
- **`abort` and `skip`.** With `abort` (the default), a failing item undoes the whole transition, and the error names the effect and the item (`details.item`: its index, plus the row id for a fired step). With `skip`, a refused item is undone alone and listed in the result. The result is `effects.<key>` = `{ count, ids, skipped }`, and the run history records the count and the skipped items. `skip` covers refusals about the data: failed checks, conflicts, invalid values and duplicates. A database timeout, deadlock, serialization failure, lock contention, broken connection, pipeline timeout or internal error always undoes the whole step. So does a fault of the step's definition (`invalid_definition`, such as `effect_limit`, or a nested list over the cap): every item would hit it, so `skip` never hides it. With `skip`, each writing item opens its own savepoint. More than 64 of them in one step cost the database extra work, so keep `skip` lists short where you can.
- **`{ id }` target.** `target: { id: '{{item.id}}' }` picks the row with that id in the effect's table. It works in `update_row` and `fire_transition` outside a `for_each` too.
- **Fired `input`.** A `fire_transition` can carry `input`. It is validated against the fired transition's `inputSchema`, seen by its checks, and recorded in the fired transition's run history.
- **Locks.** A step at the cap holds its row locks for its whole run (about 7 to 11 seconds at 100 items, measured). Another step's commit that needs one of those rows waits up to 4.5 seconds per attempt (its `lock_timeout`, just under the 5 second statement timeout), then answers the retryable `409 conflict` with reason `lock_contention` ("another write holds a lock this one needs; try again") after the one retry a fire makes, instead of a statement timeout. A plain row write from the API, and a run start with start effects, have no such limit yet. Keep large loops for steps that don't run while people edit the same rows.
- **Who writes.** Effects run as the workflow actor, not as the person who fired the transition. The open gap G3 (the access of the workflow's publisher does not govern what its effects write) is unchanged.

The builder edits `for_each` in the Effects tab of a transition. A fired step's `input` is edited there too: pick the step, then give each of its inputs a value, a template over the row or the loop item, or an expression. The names come from the step's input schema, and the deploy runs the same checks.

## Optional transitions and tasks

A record is a task for a person when the workflow has something they can do on it. That is what fills My tasks, the counts, the per-table badge and the Waiting on me view. A transition can be marked **optional** (the checkbox "Optional: offered, but doesn't make the record a task" in the builder). Take "Reopen to change" on an Active record: people may want it, but an Active record is not waiting on anyone.

- A record counts as a task only while at least one of its available transitions is not optional.
- A task still lists all of its available transitions, optional ones too.
- An optional transition is offered everywhere else as usual: the record page, "More actions" in the ops grid's pinned Action column (on a row that waits on the reader; the Status column is the pill only), and the bulk bar where it is bulk-capable.
- Optional changes nothing about who may fire the transition or what it does. It only decides whether it makes the record a task.

## In Sample Ops

Work orders follow the `work_order` workflow. A person opens a record and takes an action from the ones the current state allows.

![Taking Assign on a work order: the checks the transition runs before it commits](../assets/shots/ops-take-action.png)

## Limits

- How a queued job later starts or signals a run is not drawn. This page does not describe it.
- Automatic follow-up moves happen after the commit. They are separate transactions.
- A `for_each` takes no list from a query or a form field directly (a function can return one), cannot nest, and cannot post to a ledger. It also cannot fire a transition, or create a row whose on_create workflow, that posts to a ledger: saving refuses it with `for_each_inner`.
- The list of triggers and rules is in the reference. This page covers the shape only.

## Go deeper

- Feature reference: [Workflows](../reference/features/workflows.md) and [Engine](../reference/features/engine.md)
- Architecture: [Engine](../architecture/deep-dives/engine.md)
- Atlas L3 page: added in Task 14-24
