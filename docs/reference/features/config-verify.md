# wb verify

`wb verify` says what works and what fails after a deployment. It tests the objects that deployment changed (the objects whose recorded hash it wrote) and every caller of a changed function. It reads and tests; it changes no configuration. The only workspace rows it can cause are the ones listed under "What verify writes".

## Route and job
- `POST v1/workspaces/:ws/config/verify {deploymentId?, accessTests?}` answers 202 `{deploymentId, runId}`. The default deployment is the latest one started, whatever its result: a failed deployment is picked too, and its `apply` failure row stays in the result. `runId` is the token of this run. The verify runs as a `config.verify` job on `wb_maintenance`, like a plan.
- `GET v1/workspaces/:ws/config/verify/:deploymentId` reads the stored result `{deploymentId, rows, finishedAt?}`. `finishedAt` is set when the job is done; the POST clears it and stores the new `runId`. The result carries the `runId` of the run it belongs to: the CLI waits for its own token (a result of an older run is ignored; a newer run's result means it was superseded, exit 1), and a run that was superseded never overwrites the newer result. Both fields are optional for older servers and clients.
- Scope: `config:plan` (an API key). A session needs `manage_workspace` or `manage_tables`; a break-glass session is refused. A key's creator must still hold the right. No config permission gives 403/404 like the other config routes.
- The result lives in `config_deployments.verify` (no table of its own). Rows: `{objectId, check, status, detail, blocking?}`, at most 500.
- CLI: `wb verify [--env e] [--deployment id] [--json]`. It exits 1 when any row is `failing`, when any row is a `blocking` skip (see Statuses), and when a file of `tests/access/` does not parse (the path is named; run `wb lint` for the reason). Polling: the CLI reads the result every 2.5 seconds (`WB_POLL_MS`) for at most 10 minutes. The config routes share one bucket of 30 calls per minute per caller (burst 30), so a poll faster than every 2 seconds is refused with 429 after a while.

## Checks
| Object | Check | What it does |
| --- | --- | --- |
| workflow | `samples`, `replay` | runs the saved samples; the replay of the newest 50 transitions is `skipped` until the shadow replay (plan task 23) is on the server |
| report | `report_build` | status `broken`/`failed` is `failing`, tied to `report:<key>`; `ready` is `working` |
| connector | `connector_test:<op>` | one test call per operation through integrations execute with `test: true` and `requireReadOnly: true`; write operations are `skipped` and never called |
| inflow | `inflow_connection`, preview | the connection test, then the sync preview; only column checks and the row count are kept |
| form | `form_check` | the check of the published (or newest) version |
| access test | `access` | each `tests/access/*.yaml` expectation through view-as (ExplainService): actions and column levels |
| schedules | `schedule` | enabled schedules of the checked workflows, reports and inflows have a next run |
| rule, calc column, any other kind | `verify_check` | no check exists. A caller of a changed function (found by the reference graph) gets one blocking `skipped` row per object (`no verify check for kind X`); a directly changed object of a structural kind (table, column, rule, function, role, ...) gets one neutral row per kind (`<kind>:*`, with the count); an unknown kind gets a blocking row per object |
| deployment | `post_commit`, `apply` | work that failed after the commit, and a failed apply attempt (both stored by the apply) stay `failing`, also when the verify itself could not run |

## Statuses
- `working`: the check ran and passed.
- `failing`: the check ran and failed, or could not run for a reason that is the object's.
- `skipped`: not run, with the reason in `detail`. Two kinds:
  - neutral (no `blocking` field): skipped by design - a write operation, a paused schedule, no saved samples, the replay not being on the server, a connector turned off, an operation that needs inputs, a changed object of a structural kind.
  - `blocking: true`: skipped for a reason that hides a possible problem - the deadline, a caller without the right the check needs (401-403), a rate limit (also of the inflow preview), a per-connector limit, rows cut at 500, and a caller of a changed function that has no check (rule, calc column, ...). `wb verify` exits 1 on any of them and prints the count (`N not checked`). An older server sends no `blocking`, so its skips stay neutral.

## What verify never does
- Never calls a write operation of a connector (the flag is read from the operation and the call carries `requireReadOnly`).
- Never publishes, applies, approves or changes configuration, and never changes `inflow_connections.status` / `last_tested_at` (the connection test runs with `store: false`) nor the circuit breaker (a `test: true` call is never counted by it).
- Never stores a value: details pass through the leak guard (`redactReportText`) and carry keys, codes, statuses and counts. A connector row holds the status and class of the response, never its text.
- Never runs past its bounds: 5 minutes in all, 10 s per call, 20 operations per connector; checks not started are `skipped`.

## What verify writes
- One `integration_calls` ledger row per connector test call (context `test`, scrubbed like any call). Kept on purpose: it is the audit trail of an outbound call to a real upstream system. It is the only workspace row besides the verify result itself (`config_deployments.verify`).
- The connector test call takes the operation's rate limit bucket (the same one production calls of that operation use), so a verify of a connector that is called at its limit can be rate limited (a blocking skip).
- The inflow preview uses its own workspace bucket (`inflow:verify`) and does not take the connection's bucket that the sync's runs share.

## Limits to know
- Read-only connector operations are real calls to the upstream system, made with empty inputs (an operation with a required input is `skipped`). Only operations the connector declares read-only are called.
- A deployment older than the latest is checked against the live state, not against the state it left: a later deployment's changes show in its rows.
- Callers of a changed function are checked only when they are a workflow, report, form, inflow or connector. Other kinds (a rule, a calc column) get a blocking `skipped` row `no verify check for kind X` (there is no cheap read-only check for them yet).
- A run that a newer request superseded does no work (it checks the stored run token before it starts and before each check) and stores nothing.
- A verify started by an API key checks the key again in the job (not revoked, not expired, still `config:plan`) and its creator's membership; otherwise it stores one failing `deployment` row (`forbidden`) and calls nothing. A malformed job payload stores a failing row (`malformed_payload`) so the CLI does not wait out its deadline. There is no per-check timeout other than the 10 s per connector call and the overall 5 minute deadline.

## Deviations
- Access expectations live in the local files only (they are not in the export), so the CLI reads `tests/access/` and sends them in the request body.
- The replay check is `skipped` until plan task 23 is on the server.
