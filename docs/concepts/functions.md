# Functions

## What it is

A function is a small piece of custom code. It runs in a sandbox, so it cannot reach the database, the network or the clock on its own.

Each function has versions, an input schema and an output schema. Forms, workflow stages and syncs call it.

Instead of reading data itself, the function gets bindings. A binding is a named value the server fetches for it before it runs.

## How it works

The diagram follows one call from the caller to the audit log.

[Open the diagram](diagrams/functions.html)

1. The caller asks to run a function. It passes a reference, an input and some context such as the current row.
2. The server loads the pinned version, with its code and schemas. A reference with no version means the published one.
3. The resolver reads the bindings as the acting user. It cannot see more than that user can see.
4. The resolver checks its limits. Too many lookups, too many rows or too much time stops the call with a binding error.
5. The server merges the input and the binding values. It checks the result against the input schema.
6. A pool of worker threads takes the call. Calls wait in line, and each worker handles one call at a time.
7. Inside the worker, a fresh sandbox runs the code with a CPU limit and a memory limit. The code must be synchronous.
8. The output is checked against the output schema. A function failure comes back as a result, not as a thrown error.
9. The server writes one audit row, with a hash of the input and the output. The caller then gets the result.

## In Sample Ops

Filled in Task 25.

## Limits

- A call may use at most 10 lookup or query bindings, and 5,000 rows in total.
- Binding work stops after 2 seconds.
- The code gets 100 ms of CPU and 16 MB of memory. The output may be up to 1 MB.
- The code cannot use promises, `Math.random` or the system clock. It uses the helper `h` and the call's own time.
- If the audit write fails, the whole call fails. A result is never returned without a record, unless the caller turned the audit off.

## Go deeper

- Feature reference: [Functions](../reference/features/functions.md)
- Architecture: [Functions](../architecture/deep-dives/functions.md)
- Atlas L3 page: added in Task 14-24
