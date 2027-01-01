# Config as code

## What it is

A workspace can be described as a folder of text files, kept in git. The `wb` command line tool turns that folder into changes on a workspace: it reads the files, asks the server to plan the change, and applies the plan after a second person approves it.

The folder is a **package**. It has one file per object, in a fixed layout, so a diff in git is a diff of the workspace. For example:

- `wb.yaml` is the manifest (its `formatVersion`, and the lowest platform version the package needs).
- `environments/dev.yaml` and `environments/prod.yaml` say which server and workspace each environment is, and give its values and secret names.
- `workspace/settings.yaml` and `workspace/roles/<role>.yaml` hold workspace settings and roles.
- `tables/invoice/table.yaml`, `tables/invoice/access.yaml` and `tables/invoice/views/open.yaml` describe a table, who sees it and a view of it.
- `workflows/approve-invoice/workflow.yaml` and `workflows/approve-invoice/transitions/approve.yaml` describe a workflow and its transitions.
- `forms/`, `functions/`, `rules/`, `reports/`, `connectors/` and `inflows/` hold the other kinds.

The full list of paths is in `packages/config-format/src/layout.ts:11-39`. The package code lives in `packages/config-format`, which both the CLI and the server use, so they read and write files the same way.

An **environment** is one place the package can be deployed to, such as `dev` or `prod`. See [Environments](environments.md).

## How it works

The overview diagram shows the files, the CLI, the server's plan and apply steps, and the watch that follows.

[Open the overview diagram](diagrams/config-as-code.html)

### The loop

1. **Pull.** `wb pull` writes the workspace's current state as files. `wb pull --adopt` only adds files for objects the workspace has and the folder lacks, and changes nothing that is already local (`packages/cli/src/main.ts:25-26`).
2. **Edit and lint.** You change the files. `wb lint` checks them locally, and `wb rename <kind> <from> <to>` renames an object's key in the files, every reference and a rename journal included (`:35-36`).
3. **Diff or plan.** `wb diff` asks the server what the files would change, with no checks (`:27`). `wb plan` asks the server to plan: it stores a plan, prints its id, and exits 1 when a check blocks it, or 2 on warnings with `--strict` (`:28`).
4. **Approve.** A second person approves the plan in the app. The CLI cannot do this (`:29`).
5. **Apply.** `wb apply --env <name> --plan <id>` applies exactly that plan.
6. **Verify and watch.** `wb verify` tests what the deployment changed. `wb watch` compares failures before and after the deploy (`:33-34`).

`wb status` lists, for each environment, the last deployed commit, the lock mode, and how many objects were edited outside a deploy. It exits 3 when there is drift (`:31`, `packages/cli/src/commands/status.ts:41`).

Exit codes are the same for every command: 0 ok, 1 blocked, 2 warnings with `--strict`, 3 drift (`:42`).

### Planning

`POST /v1/workspaces/:ws/config/plans` stores the request and queues a job, and a worker makes the plan (`apps/server/src/modules/config/plan/config-plan.service.ts:112-119`). The worker works from a read-only snapshot, so a check that tries to write fails the plan (`:70-72`).

The plan does these things in order (`:179-224`):

- parses the files and lints them. Any error stops the plan with `package` findings;
- exports the workspace's current state and works out the changes between the two;
- looks for refusals the server can see without a lock;
- runs the built-in checks, such as references, secrets, schedules, inflow mappings, data safety, drift, and the shadow checks that replay recent traffic (`apps/server/src/modules/config/plan/checks.ts:137`).

The result is a list of changes and a list of findings. A finding either warns or blocks. The report holds codes, keys and counts, never values. A plan is good for 24 hours (`config-plan.service.ts:29-30`).

`wb apply` with no `--plan` plans and applies in one call. It works only on a workspace that is not locked, and it still needs a second person's approval. So a new plan always stops with `needs: approval` and the plan id (`packages/cli/src/commands/plan.ts:123-126`, `config-plan.service.ts:357-359`).

### Approval

Applying needs the approval of a second person. The approver is a signed-in admin with `manage_workspace`, and a key never approves (`config-plan.service.ts:256-257`). The approval is stored against the plan's id and hashes. The apply refuses when the approver is also the applier, or when the approver cannot approve config for the workspace (`apps/server/src/modules/config/apply/config-apply.service.ts:430-449`).

An approver also decides which blocking codes the applier may accept. Only a few can be accepted: in `dev` and `development` any check except the hard ones (package, platform, refusal, plan, placeholder, references, secrets, schedules, inflow mapping), and anywhere else only `drift` (`config-plan.service.ts:32-34`, `:291-296`).

### Applying

The apply engine runs one package in one transaction (`config-apply.service.ts:158-168`).

- Before the transaction it checks who is calling, the four-eyes rule, and the refusals that need no lock.
- Inside, it takes a per-workspace advisory lock with `pg_try_advisory_xact_lock`. If another apply is running, this one is refused at once as `apply_in_progress` instead of waiting (`:458-460`).
- It exports the state again, compares it with the plan, and applies the changes in rank order. Removals run after everything else (`:508-511`).
- It writes a `config_deployments` row, the hash of each applied object, and a counts-only audit entry (`:514-533`).
- After the commit it does the post-commit work. A failure there is recorded as a code on the deployment (`:209-219`).

A failure inside the transaction rolls everything back and writes a `failed` deployment row in its own transaction (`:220-221`).

### Draft-only stubs

A workflow, form, function or rule can exist in the workspace as a draft that has never been published. These objects get special handling, so that a pull does not hide them and an apply does not damage them.

- **Export.** `GET .../config/export` asks for drafts, and writes each unpublished object as a stub with `status: draft-only`: its key and name, and an empty body that is valid for its schema (`apps/server/src/modules/config/config.controller.ts:44`, `packages/config-format/src/draft-only.ts:13-68`). The export an apply compares against does not ask for drafts. There, an unpublished object is listed as omitted, so a create cannot collide with its key (`apps/server/src/modules/config/export/config-export.service.ts:146-149`).
- **Pull.** A stub never replaces or deletes a local file that is not itself a stub, so work you have done on a draft is kept (`packages/cli/src/commands/pull.ts:68-80`). An object that refers to a stub is left out of the pull, so the pulled files do not fail the next plan (`config-export.service.ts:174-178`).
- **Lint.** A stub gives an `unpublished_object` warning (`packages/config-format/src/lint.ts:35-38`).
- **Plan and apply.** A stub is read as absent on both sides. It adds, changes and removes nothing, whatever the workspace holds under that key. An object the workspace holds only as a draft stays in the omitted list, so a published file over it is still blocked (`apps/server/src/modules/config/apply/apply-plan.ts:32-38`).
- **Dangling references.** A published object that refers to a stub the workspace has no published version of would point at nothing. The plan is refused with `unpublished_reference`, but only when the plan adds or changes that referrer. A referrer the plan leaves alone is not a problem, because it already is what the workspace holds (`apply-plan.ts:39-50`, `:92-97`). A column, view, rows or access change counts as a change of its table here.
- **Settling.** After the plan is made, a stub stands for the published object the workspace holds under its key, or for nothing. The appliers never see a stub's empty body (`apply-plan.ts:52-68`).

For example, say `workflows/approve-invoice/workflow.yaml` is a stub, because that workflow has never been published, and `tables/invoice/table.yaml` is bound to it. If you only edit the `forms/` folder, the plan has no change on the table, and it goes through. If you edit the invoice table, the plan is refused until the workflow is published, or the binding is removed.

### Lock mode

A workspace is `open` or `locked`. A locked workspace changes by plan and approval only: routes tagged as config writes answer `config_locked` while it is locked and no unlock window is open (`apps/server/src/modules/config/lock/config-lock.interceptor.ts:12-17`). Only the workspace owner, on a signed-in session, locks or unlocks (`config-lock.service.ts:12-17`). The [lock reference](../reference/features/config-lock.md) has the full rules.

### After the deploy

`wb watch` calls the watch route for a finished deployment. The server counts failures in two windows of equal length, one before and one after the deploy, and ties each count to the objects the deploy changed through the reference graph. The answer is stored on the deployment and holds object ids and counts only (`apps/server/src/modules/config/watch/config-watch.service.ts:19-23`, `:42-56`). The CLI exits 2 when a failure tied to the deploy grew (`packages/cli/src/main.ts:34`).

## In Sample Ops

Filled in Task 25.

## Limits

These are true of the current code. Each names where to look.

- **The CLI cannot approve.** Approval happens in the app, by a second signed-in admin (`packages/cli/src/main.ts:29`, `apps/server/src/modules/config/plan/config-plan.service.ts:256-257`). A push never approves itself. Whether a workspace could be exempt from four eyes is an open decision and is not built (`config-plan.service.ts:357-359`).
- **The CLI does not sign requests.** Keys for `wb` must be created without request signing for now (`packages/cli/src/main.ts:43`).
- **One apply at a time, and no queue.** A second apply on the same workspace is refused with `apply_in_progress`, not queued (`apps/server/src/modules/config/apply/config-apply.service.ts:459-460`).
- **Plans expire after 24 hours.** The status is decided when the plan is read (`config-plan.service.ts:29-30`, `:228-229`). An old plan has to be made again and approved again.
- **Little can be accepted outside dev.** In other environments an applier can accept only a `drift` finding (`config-plan.service.ts:291-296`).
- **Rows in config are capped.** A config-data table holds at most 5000 rows in the package (`packages/config-format/src/lint.ts:9`, `:79`).
- **A stub carries no content.** Work on a draft is not in the package. It stays in the workspace, and a pull keeps your local files over a stub (`packages/config-format/src/draft-only.ts:10-12`, `packages/cli/src/commands/pull.ts:68-71`).
- **Referrers of a stub are missing from a pull.** An object that refers to an unpublished object is left out of the pulled files, with the reason `depends_on_omitted`, so the package does not show everything the workspace holds (`apps/server/src/modules/config/export/config-export.service.ts:174-178`).
- **The unpublished-reference refusal only covers touched referrers.** A referrer the plan leaves alone is not checked (`apps/server/src/modules/config/apply/apply-plan.ts:92-94`).
- **A stale comment names a function that does not exist.** The header of `withoutDraftOnlyFiles` says the refusal is made by `refuseUnpublishedReferences` (`apply-plan.ts:36`). No such function exists. The refusal is written inline in `planChanges` (`apply-plan.ts:94-97`).
- **`wb upgrade` does nothing yet.** It is a no-op while the format version is 1 (`packages/cli/src/main.ts:24`).
- **Money setup is not in the package.** The file kinds have no ledger or payments kinds (`packages/config-format/src/model.ts:100-103`). Buckets, ledger settings and payment connectors are set up outside config as code. See [Ledger and payments](ledger-and-payments.md).

## Go deeper

- Feature reference: [Lock mode](../reference/features/config-lock.md), [Plan report](../reference/features/config-plan-report.md), [Environment overlay](../reference/features/config-env-overlay.md), [Verify](../reference/features/config-verify.md) and [Watch](../reference/features/config-watch.md)
- Related concepts: [Environments](environments.md) and [Workspaces and tenancy](workspaces-and-tenancy.md)

## In Sample Ops

The package in `examples/sample-ops` is the workspace as files. After `wb apply`, the workspace settings page shows what the package set.

![The workspace settings the Sample Ops package manages](../assets/shots/builder-config-plan.png)
