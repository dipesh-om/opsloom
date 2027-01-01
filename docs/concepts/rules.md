# Rules

## What it is

A rule is a named, versioned calculation. It takes typed inputs and returns one typed output. Calculated columns and row checks call rules, and so do other rules.

A rule has one of four kinds: an expression, a decision table, a term list or a short piece of code. The first three are JSONLogic-style JSON. The fourth runs in a sandbox. All of them are evaluated by one pure library, `@wb/logic`, which does exact decimal arithmetic and never reads the clock.

## How it works

The diagram shows the rules module on the server, the queue behind it and the stores it uses.

[Open the diagram](diagrams/rules.html)

1. A person edits a rule through the Rules API. Each save writes the rule's single draft.
2. The author can try the draft on sample input and run its saved tests. Both go through the rule runner.
3. To publish, the author picks an effective date. The server checks four-eyes (if the workspace turns it on), validates the draft, runs the saved tests, checks the date, and checks the callers that follow the rule.
4. If every check passes, the draft becomes the next numbered version. The server replaces the rule's usages and writes an audit entry.
5. In the same transaction, publish queues one recompute job for each calculated column that follows the rule.
6. The runner asks the resolver for the rules a rule calls. The resolver picks the published version in force on the date, or the pinned version if the call pins one.
7. The runner hands the rule and its callees to `@wb/logic`. A code rule goes to the function pool instead.
8. When a row is written, the calculated-column step runs the column's rule through the same runner.
9. A recompute job pages through the table's rows in chunks. It rewrites each row as the system, so every calculated column is recalculated.

## In Sample Ops

Filled in Task 25.

## Limits

- A rule runs as of a date. The version used is the one published and in force on that date.
- A version is immutable once published. To change it, publish a new version.
- A code rule is a leaf. It cannot call other rules, and an expression cannot call a code rule.
- Calls nest at most 10 deep, and a loop is refused.
- Evaluation has hard limits, for example 5,000 nodes and 100,000 operations. Going over one gives the error `limit`.
- A publish queues at most a fixed number of column recomputes. Past that it is refused with a conflict.
- A recompute skips rows whose workflow state locks the column.

## Go deeper

- Feature reference: [Rules](../reference/features/rules.md)
- Architecture: [Engine](../architecture/deep-dives/engine.md) and [Extending](../architecture/deep-dives/extending.md)
- Atlas L3 page: added in Task 14-24
