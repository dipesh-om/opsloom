# Config as code: schedules of an environment

`gateSchedules(desired, current, environment)` (`apps/server/src/modules/config/apply/schedules.ts`) is the one place that decides which schedules an environment runs. Plan and apply both call it. (The earlier `applyEnvOverlay` was never wired in and is gone.)

- **The list a request sends.** `environment.schedules.run` of a plan or apply request (what `wb` reads from `environments/<env>.yaml`; a scripted apply can send the same) stands for the environment file when the request's files carry none (`withSentSchedules`). A file in the files wins, and an empty list sent is no file. So a scripted apply and the CLI agree.
- **Production** (`prod`, `production`, any case) keeps every schedule as written.
- **Any other environment** is dev or QA. With an environment file in the package, every schedule is paused unless the file's `schedules` lists it, and the apply says so (`schedule_paused`, with the key):
  - workflow invokers of kind `schedule` get `enabled: false` (`workflow: <workflow>.<invoker>`); webhook, manual and event invokers are not schedules;
  - inflow syncs with `trigger: schedule` get `enabled: false` (`inflow: <key>`);
  - reports with a refresh `schedule` get `schedule: null` (`report: <key>`; a report has no enabled flag, refresh-on-change stays); only where the package has an environment file for the environment (with none, a report schedule is left as it is and never refused);
  - workflow state timers are runtime behaviour of a run, not registered schedules: not touched.
- **No environment file** (a typo, staging): the environment is not known. A schedule the apply would start there is refused (`schedule_environment_unknown`, keys only); one the workspace already runs is left as it is.
- It only pauses. A schedule the file already disables stays disabled even when listed. Spaces around the colon in a list entry are ignored; unknown kinds and keys match nothing.
- Pure: the input is not changed, and gating twice gives the same result.

## Invoker keys

Before anything is written, the apply refuses (code and workflow id only, never the key):

- a schedule invoker whose key looks like a secret (it contains `secret`, `token`, `password`, `credential`, `apikey` or `privatekey`, ignoring case and punctuation): `workflow_invoker_key_secret_like`, because schedule keys appear in warnings, the audit and the environment files' lists;
- an invoker added under the key of an invoker the files do not show: `workflow_invoker_key_taken`;
- two invokers of one workflow with the same key: `unsupported_change`.

Tests: `apps/server/src/modules/config/apply/schedules.spec.ts` and `apps/server/test/integration/config_apply_logic.int-spec.ts`.

## Allowed write hosts and mocks (pure rules)

`apps/server/src/modules/config/env-safety.ts` holds the two runtime rules of an environment file; the executor and the apply that store `settings.config.allowedWriteHosts` / `settings.config.mocks` call them in a later slice (not wired yet).

- `writeHostAllowed(allowed, host, readOnly)`: no list (`null`) allows everything; a read-only operation is always allowed; any other operation needs its host listed, exactly or under a `*.domain` entry (subdomains only, never the bare domain, never a bare `*`). Case, a trailing dot, a port and spaces are ignored. An empty list or a missing host refuses (code `host_not_allowed` when wired).
- `mockFor(mocks, 'connector.op', { environment, configMode })`: the canned response (a copy), only outside production (`prod`/`production`, any case) or when `config_mode` is `open`; a missing or empty environment name counts as production. Inherited keys such as `constructor` never match.

Tests: `apps/server/src/modules/config/env-safety.spec.ts`.
