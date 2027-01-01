# Config-as-code conformance fixtures

Fixtures for the end-to-end suite of the config-as-code feature (spec section 10, plan Task 31). Fictional data only; no secret values, internal IDs or timestamps.

- `package/`: one workspace package (formatVersion 1) with at least one object of every kind: every user column type, access and masking, roles, a config-data table with rows, a workflow with every invoker kind and emitter target, timers and a sample, forms, functions and rules with tests, a report with a refresh schedule, connectors with operations, inflows, shared views, workspace attributes, a locked environment and access expectations. It is the canonical output of `wb pull`: parsing and rendering it gives the same bytes.
- `mutations/*.patch.yaml`: one patch per kind for add, change, rename and remove (a kind that cannot be renamed, or has no add, has no such patch). Each lists its `edits` and the plan entries (`expect`) a plan over an empty target returns, with the verdict. State, transition and operation changes fold into their workflow or connector entry, so `fields` names what changed.
- `breaking/*.yaml`: one file per "blocks" code of spec 4.1 (some codes have two). Each has a `seed` (what the target holds, as fictional rows and counts), the `patch` over `package/`, and the expected `blocks` finding with its code, count and hint. Nothing may change in the target.
- `support.ts`: loads the package and applies a patch (`set`, `insert`, `remove`, `create_file`, `write_file`, `delete_file`, `move_file`, `journal`; paths look like `columns[key=seats].label`).

`packages/config-format/src/conformance.test.ts` checks the package round trip, lint, the coverage of kinds and codes, and that every patch applies and gives the plan entries its file lists. The server-side tests (`config_conformance.int-spec.ts`) and the Playwright test wait for the apply and plan tasks.
