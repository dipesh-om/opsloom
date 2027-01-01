# Environments

## What it is

An environment is one place a config package is deployed to, for example `dev`, `staging` or `prod`. Each one is a file in the package, `environments/<name>.yaml`. The file says which server and which workspace the `wb` CLI talks to, and what is different about that place.

A file looks like this:

```yaml
key: staging
server: https://wb.staging.example
workspace: sample-ops
lock: locked
values:
  PARTNER_BASE_URL: https://sandbox.partner.example
secrets:
  - PARTNER_API_KEY
schedules:
  - workflow: invoice_chase.daily
allowedHosts:
  - "*.sandbox.partner.example"
mocks:
  - operation: partner.send_sms
    response: { ok: true }
```

The fields:

| Field | Meaning |
|---|---|
| `key` | The environment's name. It must equal the file name (`packages/config-format/src/parse.ts:65`). |
| `server`, `workspace` | Where the CLI sends its requests, and which workspace (a slug or an id). |
| `lock` | `open` or `locked`. |
| `values` | Non-secret substitutions for `${NAME}` placeholders in the package. |
| `secrets` | The names of secrets that must be set in this environment. Never values. |
| `schedules` | The schedules that run here. In a non-production environment every other schedule is paused. An entry that names a workflow, invoker, inflow or report the package does not have is a lint error (`unresolved_ref`). |
| `allowedHosts` | An allow-list of hosts that write operations may call. |
| `mocks` | Canned responses for connector operations, each keyed by `operation`. |

The file shape is `packages/config-format/schemas/environment.schema.json`. It rejects any other field. Environment files are not managed config. They stay on the machine and are left out of the package hash (`packages/config-format/src/hash.ts:108`).

## How it works

The diagram shows one command, from the file to the server.

[Open the diagram](diagrams/environments.html)

1. **The CLI reads the file.** `resolveEnv` checks the name, parses the YAML against the schema and checks the workspace is a plain slug or id (`packages/cli/src/env.ts:33`). A problem stops the command before any request is made.
2. **The CLI finds the key.** An API key is stored per environment, together with the server origin it was stored for. `loadKey` refuses to send it anywhere else, so editing `server:` in the file cannot redirect a key (`packages/cli/src/credentials.ts:83`). In CI the key comes from `WB_API_KEY_<ENV>`, and `WB_SERVER_<ENV>` must then pin the server (`packages/cli/src/credentials.ts:20`).
3. **The request carries the environment.** `wb plan`, `wb diff` and `wb apply` send the package files without `environments/`, plus the resolved environment: its name, values, schedules, allowed hosts and mocks (`packages/cli/src/commands/plan.ts:38` and `:42`).
4. **The server checks the name.** A workspace's environment name is set by a signed-in admin with `manage_workspace`, through the config policy. An API key cannot change it (`apps/server/src/modules/config/apply/config-apply.service.ts:256`). A plan whose environment differs from the workspace's is refused with `environment_mismatch`, and a workspace with no environment set refuses with `environment_not_set` (`apps/server/src/modules/config/plan/config-plan.service.ts:103`). So the file cannot claim to be `dev` against a workspace that is `prod`.
5. **The server uses the values.** Placeholders in the package are resolved with `values`. A placeholder with no value, or one that stands in a credential field, stops the plan (`apps/server/src/modules/config/apply/config-apply.service.ts:307`).
6. **Schedules are gated.** In `prod` or `production` every schedule runs as written. Anywhere else a schedule stays paused unless the file lists it, and the plan reports each paused one (`apps/server/src/modules/config/apply/schedules.ts:35`). When the gate has no environment file to read (see Limits), a schedule that would newly start is refused with `schedule_environment_unknown` (`schedules.ts:69`), and a schedule that is already running is left alone. See [config-env-overlay](../reference/features/config-env-overlay.md).
7. **Dev is more forgiving.** A person may accept some blocking findings with `accept` only in `dev` or `development`. Elsewhere only `drift` can be accepted (`apps/server/src/modules/config/plan/config-plan.service.ts:291`).

### Secrets

The package never holds a secret value. A connector or inflow only says which secret name it uses. A person sets the value per environment with `wb secrets set NAME --env <name>`. The value comes from a hidden prompt or from stdin, never from an argument (`packages/cli/src/commands/secrets.ts:60`).

On the server the value is sealed and stored by name. It can be written and replaced, and never read back. `wb secrets list` shows the name, whether it is set, who changed it and when (`apps/server/src/modules/config/secrets/named-secrets.service.ts:44` and `:65`). Names are upper case letters, digits and `_`, up to 64 characters, starting with a letter. The `secrets:` list in the environment file makes `wb secrets list` show a declared name as not set, so a missing one is easy to see (`packages/cli/src/commands/secrets.ts:82`).

### Write hosts and mocks

Two more rules are written for an environment. They are plain functions in `apps/server/src/modules/config/env-safety.ts`:

- **Write hosts.** With no list, everything is allowed. A read-only operation is always allowed. Any other operation needs its host in the list, either exactly or under a `*.domain` entry. A subdomain entry never matches the bare domain, a bare `*` matches nothing, and an empty list refuses everything (`:23`).
- **Mocks.** A canned response is used only outside production, or when the workspace lock mode is `open`. An empty environment name counts as production (`:45`).

Both are not used by anything yet. See Limits.

## In Sample Ops

Filled in Task 25.

## Limits

These are true of the current code. Each names where to look.

- **The write-host and mock rules are not enforced.** `writeHostAllowed` and `mockFor` have no caller outside their own tests. The file header says the executor wiring is "a separate slice" (`apps/server/src/modules/config/env-safety.ts:3`). The server accepts `allowedHosts` and `mocks` in a plan request (`packages/types/src/config.ts:65`) and nothing stores or applies them. A listed host does not block a call, and a mock does not replace one.
- **The file's `lock` field does nothing.** `resolveEnv` copies it into `mode` (`packages/cli/src/env.ts:53`) and no command reads it. It is not in the request sent to the server (`packages/cli/src/commands/plan.ts:44`). The real lock is a workspace setting, changed through the lock routes (`apps/server/src/modules/config/lock/config-lock.service.ts:56`).
- **The environment file may not reach the schedule gate.** The CLI deletes `environments/` from the files it sends (`packages/cli/src/commands/plan.ts:38`). The server builds the package from those files only, so its environments map is empty (`packages/config-format/src/parse.ts:35`). The gate and the secrets check read the environment from that map (`apps/server/src/modules/config/apply/schedules.ts:37` and `apps/server/src/modules/config/checks/secrets.check.ts:37`). Read this way, a non-production plan sent by the CLI sees no environment file, so the `schedules` list is not honoured: a schedule that would newly start is refused with `schedule_environment_unknown` (`apps/server/src/modules/config/apply/schedules.ts:69`), and one already running is left alone. It also reads no declared `secrets`. This was found by reading the code, not by running a plan.
- **Environment names are checked twice, with different rules.** A name may use capitals and `-` (`packages/cli/src/env.ts:19`), but credential variables need lower case letters, digits and `_` only (`packages/cli/src/credentials.ts:12`). An environment such as `qa-eu` resolves, then fails at the key lookup.
- **Only the names `dev`, `development`, `prod` and `production` mean something.** They are matched by pattern, any case (`apps/server/src/modules/config/apply/schedules.ts:6` and `apps/server/src/modules/config/plan/config-plan.service.ts:34`). Any other name, such as `staging`, is treated as a non-production environment with no special rights.
- **The workspace's environment is set by hand.** There is no CLI command for it. It is part of the config policy and needs a signed-in admin (`apps/server/src/modules/config/apply/config-apply.service.ts:256`).
- **Schedules can only be paused.** The gate never starts one. A schedule the package already disables stays disabled even when the file lists it.

## Go deeper

- Feature reference: [Config as code: schedules of an environment](../reference/features/config-env-overlay.md) and [Config lock](../reference/features/config-lock.md)
- Concept: [Config as code](config-as-code.md)
