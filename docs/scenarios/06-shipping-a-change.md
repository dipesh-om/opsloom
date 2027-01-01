# Scenario 6: shipping a change

## The story

Maya is an admin at Sample Ops, a fictional field-service company. Supervisors say the 480-minute chase on assigned work orders is too slow, and Maya wants 240. She does not click through the app. She treats the workspace as files: she pulls the current state, edits one YAML file, asks the server what the change would do, gets a second admin to approve the plan, applies it, and then watches for new failures. If failures grow, she goes back to the last good commit. The team later lets CI do the same steps on every merge.

## How the platform does it

Open the [workflow diagram](diagrams/06-shipping-a-change-workflow.html). It follows the commands in order: `wb pull`, the edit, `wb plan`, the blocked-or-ready verdict, the second person, `wb apply --plan`, the deployment row and `wb watch`. Read it left to right along the solid arrows; the dashed arrows are the other routes (`wb rollback` and the CI workflow) that join the same plan and apply steps.

Open the [lifecycle diagram](diagrams/06-shipping-a-change-lifecycle.html). It shows what happens to one plan and its deployment: the stored plan statuses (running, ready, failed, expired, applied), the apply transaction that sits between ready and applied, and the two outcomes of `wb watch`. Solid arrows are the normal path; red states are failures, and the dashed arrows are recoveries (a rolled-back apply leaves the plan usable, and a rollback starts a new plan).

Things the diagrams state as unknown or not traced: how the approval is recorded from the app (the guides say it goes through the API today), and that the generated CI workflow calls `wb watch` without `--deployment` while `watch.ts` requires one.

## The config

The package root names the workspace and the format it expects.

<!-- snippet: examples/sample-ops/wb.yaml#L1-L4 -->
```yaml
name: sample-ops
formatVersion: 1
minPlatformVersion: "1.0.0"
description: "Fictional field-service workspace: the platform's demo, e2e fixture and config-as-code conformance input"
```

The file Maya edits is the work order workflow. The `sla_chase` timer notifies supervisors after 480 minutes in `assigned`; she changes `afterMinutes` to 240.

<!-- snippet: examples/sample-ops/workflows/work_order/workflow.yaml#L55-L64 -->
```yaml
timers:
  - action: notify
    afterMinutes: 480
    businessHours: true
    channel: in_app
    key: sla_chase
    roles:
      - supervisor
    stateKey: assigned
    transitionKey: null
```

Each environment is a file under `environments/`. It holds the workspace key, the lock mode and the values and schedules that are specific to that environment.

<!-- snippet: examples/sample-ops/environments/local.yaml#L3-L9 -->
```yaml
workspace: sample-ops
lock: open
values:
  PARTS_SUPPLIER_URL: http://127.0.0.1:3999/parts
  SITE_DIRECTORY_URL: http://127.0.0.1:3999
secrets: []
schedules: []
```

## Try it

1. Start a T1 stack: `node scripts/stack.mjs up shipping 554 --tier t1`. This restores the Sample Ops snapshot, so the workspace already holds the package.
2. Start the server for that stack as described in [run the stack locally](../guides/run-the-stack-locally.md), then store an API key for the environment: `node packages/cli/bin/wb.mjs login --env local --dir examples/sample-ops`.
3. Pull the current state: `node packages/cli/bin/wb.mjs pull --env local --dir examples/sample-ops`. Nothing should change on a fresh T1 stack.
4. Edit `afterMinutes` in `examples/sample-ops/workflows/work_order/workflow.yaml` from `480` to `240`.
5. Ask the server what that does: `node packages/cli/bin/wb.mjs diff --env local --dir examples/sample-ops`, then `node packages/cli/bin/wb.mjs plan --env local --dir examples/sample-ops`. Note the plan id. Exit code 1 means the plan is blocked.
6. Have a second admin approve the plan (the CLI cannot), then apply it: `node packages/cli/bin/wb.mjs apply --env local --plan <plan id> --dir examples/sample-ops`. Note the deployment id.
7. Watch the deployment: `node packages/cli/bin/wb.mjs watch --env local --deployment <deployment id> --for 5m --dir examples/sample-ops`. Exit code 2 means a failure tied to the deploy grew.
8. Undo it: revert the edit, commit, then `node packages/cli/bin/wb.mjs rollback --env local --to <good commit> --dir examples/sample-ops`. The working tree must be clean, and the workspace must be open. Because the push path needs approval, the rollback answers `needs: approval` (exit 1): a second admin approves the plan, then `wb apply --plan <plan id>` finishes it.
9. To see the CI workflow without applying anything, run `node packages/cli/bin/wb.mjs init /tmp/ops-copy --ci github` in a scratch directory and read `.github/workflows/wb.yml`.

Remember to run `node scripts/stack.mjs down shipping` when you are done.

## Related

- [Config as code](../concepts/config-as-code.md)
- [Environments](../concepts/environments.md)
- [Promote from dev to qa to prod](../guides/promote-dev-qa-prod.md)
- [The approval flow](../guides/approval-flow.md)
- [Run the stack locally](../guides/run-the-stack-locally.md)
