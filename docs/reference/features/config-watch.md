# Config watch: failures before and after a deploy

`POST /v1/workspaces/:ws/config/deployments/:id/watch` with `{ "forMinutes": 1..1440 }` (`apps/server/src/modules/config/watch/`) compares what failed in two equal windows around `config_deployments.finished_at` and ties the failures to what the deploy changed. The answer (`WatchDTO`) is stored on `config_deployments.watch` and read back by `GET deployments/:id`. It holds object ids and counts only.

## Windows
Length = `min(forMinutes, time since finished_at)`. Before = `[finished_at - length, finished_at)`, after = `[finished_at, finished_at + length)`. A watch that polls therefore compares like with like from the first minute. Length 0 gives no rows. A deployment without `finished_at` is 409; an unknown deployment, or one of another workspace, is 404.

## Failure sources (`failure-sources.ts`, `FailureSource.count(tx, ws, from, to)`)
| Source | Object id |
| --- | --- |
| Failed workflow runs (`workflow_runs.status = failed`) | `workflow:<key>` |
| Failed steps in `run_history.steps` | `transition:<workflow>.<transition>` |
| Failed connector calls (`integration_calls.ok = false`) | `operation:<connector>.<operation>` |
| Failed inflow runs and rejected rows (`inflow_runs`, `inflow_run_errors`) | `inflow:<sync key>` |
| Dead-letter entries of the workspace | `queue:<source queue>` |
| Reports that are `broken`, by last update | `report:<key>` |

`scheduler_runs` has no workspace column, so it cannot be read per workspace. Failed scheduled work of a workspace is a scheduled sync, which the inflow source counts.

## Tie to the deploy (`watch-logic.ts`)
What the deploy changed is the id list of the changes of its plan (`config_deployments.plan_id` -> `config_plans.result.changes`). The ledger `config_applied_objects` is not used: it keeps the last hash of every object, so a first deployment would own everything and a later one would take an object from an earlier one. Only a deployment with result `applied` has a change set (a failed one rolled back, though it keeps its plan id). A deployment without a readable plan changes nothing here (fail closed: no failure is claimed for it).

A row is `changedByDeploy: true` when its object, or the object that owns it, was changed: a transition belongs to its workflow, an operation to its connector (an apply records `connector:<k>`, never operations). Otherwise, if a changed object reaches it through `usedBy` in the reference graph, the row is also `true` and `via` names that object; a changed connector stands for each of its operations, so a workflow that calls one is tied via `connector:<k>`. With several candidates the smallest id wins. Everything else is listed with `false`. Rows sort by `after` descending, then object id.

Inflow failures are counted per sync id and named with the key the export derives (a sync made before keys existed has none stored); a sync the export leaves out is `inflow:unexported`.

## Cost
Each scan is bounded by the uuid v7 id of its table (`id >= uuidFloor(from - 1 min)`) or by an indexed `updated_at`, so history before the window is not read. The export and the graph are built only when some failure was found, and the deployment row is not locked while the scans run.

## Access
The apply gate (`config:apply` scope; session needs the same role as apply), because the call writes the deployment's `watch`. The call is audited as `config.watch` (deployment id, minutes, row count; the key id when a key made it). Rate-limited like the other config routes. The body is strict.

## CLI
`wb watch --env <e> --deployment <id> [--for 30m]` (`packages/cli/src/commands/watch.ts`): `--for` is `30m`, `2h` or plain minutes, 1 to 1440. It asks the server every 60 s, prints a row when it first appears or changes (object, before, after, whether the deploy changed it, `via`), and stops when `finished_at + for` has passed, after one last look. The last look decides the exit code: 2 when a row with `changedByDeploy` has more failures after than before (1 stays for errors); 0 otherwise. A deployment of another environment than `--env` gives a warning. The deployment id is the one `wb apply` printed (there is no "latest deployment" call yet).

`wb rollback --env <e> --to <commit> [--accept <code>...] [--strict]` (`commands/rollback.ts`): reads the package directory as it was at the commit (`git show <sha>:<path>`; the ref is checked with `rev-parse --verify`, never passed through a shell), sends only what `wb apply` reads from disk (`wb.yaml` and the layout folders, no README.md, CI files, source, symlinks or submodules; no `environments/` or `tests/access/`), finds the repository and the package prefix through git (so a symlinked path works), refuses a file over the size limit by its bytes, and sends it through the same push (plan and apply, same checks, same approval rule) with `commit` set to the resolved id. A working tree with uncommitted or untracked files is refused before anything is sent. The working tree is never changed.
