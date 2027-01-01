# Promote from dev to qa to prod

You will use one package with one environment file per environment, ship the same commit to each in turn, check what was deployed, and go back if it is wrong. This page only shows the commands and files. It names no real servers: use your own. Start from [Your first workspace](../getting-started/first-workspace.md), where `dev` works.

1. An environment is a file `environments/<name>.yaml`. The name is what you pass as `--env`. Sample Ops ships only `local.yaml`. Copy it for each environment and change `key`, `server` and `workspace` (use the workspace UUID) to match.

<!-- snippet: examples/sample-ops/environments/local.yaml#L1-L9 -->
```
key: local
server: http://127.0.0.1:3003
workspace: sample-ops
lock: open
values:
  PARTS_SUPPLIER_URL: http://127.0.0.1:3999/parts
  SITE_DIRECTORY_URL: http://127.0.0.1:3999
secrets: []
schedules: []
```

   The server comes only from this file. Each environment has its own workspace and its own API key. `wb login --env qa` stores the key for the `qa` server.

2. Ship to dev first. Run the checks, plan, get the approval, apply ([approval flow](approval-flow.md)).

   ```
   wb lint --strict
   wb test
   wb plan --env dev
   wb apply --env dev --plan <plan id>
   ```

3. Look at where each environment stands. `wb status` shows, per environment, the last deployed commit, the lock mode, and the objects someone edited outside a deploy. It exits 3 when there is such drift. Without `--env` it lists every environment file.

   ```
   wb status
   ```

4. Check the deployment, then watch it. `wb verify` runs the tests of what the deploy changed and exits 1 if any fail. `wb watch` compares failures in the time before and after the deploy, every 60 seconds, for the time you give. It exits 2 when a failure tied to the deploy grew. The deployment id is the one `wb apply` printed.

   ```
   wb verify --env dev
   wb watch --env dev --deployment <deployment id> --for 30m
   ```

5. Repeat for `qa` and then `prod` with the same commit: `wb plan --env qa`, approve, `wb apply --env qa --plan <plan id>`, `wb verify --env qa`. Schedules in the package only run in `prod` by default. In any other environment they are paused unless the environment file lists them under `schedules`.

6. Know the lock mode. `lock: open` lets people also change configuration in the app. `lock: locked` means configuration changes only by apply; in the app the same edits are refused with `config_locked`. The owner sets the mode in the app or the API, not with `wb`. `wb status` shows the current mode. For an emergency the owner can open a time-boxed window with a reason; this is audited. See `docs/features/config-lock.md`.

7. To go back, name a commit that was good. `wb rollback` plans and applies the package as it was at that commit, with the same checks and the same approval. It refuses when your working tree has uncommitted changes.

   ```
   wb rollback --env qa --to <commit>
   ```

8. To run all this from CI instead of by hand, `wb init --ci github` writes a workflow that plans on a pull request and applies to qa and prod after merge. Production is gated by an admin comment that approves the plan.

## Known limits

- The approval always needs a second person. `wb` cannot approve, and there is no approval screen in the app yet, so it is given through the API (see the [approval flow](approval-flow.md)).
- Do not apply the whole of Sample Ops to a fresh workspace expecting success; see "What to expect today" in [Your first workspace](../getting-started/first-workspace.md).

Next: [the guide index](README.md). See also: [connect an API](connect-an-api.md).
