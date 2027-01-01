# Your first workspace in 10 minutes

You will create a workspace, get an API key for `wb`, and work with the Sample Ops package in `examples/sample-ops`. It has a work order workflow, a labour cost rule and a small check function. All data is fictional.

1. Sign in to the builder as the owner you created in [Install and run a local stack](install.md) and create a workspace. Note its id (a UUID). Take it from the workspace list the API returns for your session; no screen is described here.

2. Set the policy environment once, before the first plan. It names the environment that plans are made for. Use `dev`. Also create the roles the package refers to (`dispatcher`, `technician`, `supervisor`, `finance`) as the owner; an API key is not allowed to create roles or grant access. The policy environment is set with `PUT /config/policy` and the API key is made through the API as the signed-in owner; there is no guided screen for either today.

3. Create an API key with the scopes `config:read`, `config:plan` and `config:apply`, with request signing off. The key is shown once; keep it out of the repository.

4. Copy the package and point its environment at your stack. In `environments/dev.yaml` set `server:` to `http://127.0.0.1:<base>03` and `workspace:` to the workspace UUID (a key only acts on its own workspace and the slug gives a 403). `wb lint` has a rule, `id_in_file`, that dislikes an id in a file, so expect a finding on this edited copy; it comes from your local edit, not from the package.

   ```
   cp -r examples/sample-ops ~/sample-ops && cd ~/sample-ops
   ```

5. Store the key. `wb` reads it from the terminal, never from an argument, and keeps it per server origin.

   ```
   wb login --env dev
   ```

6. Run the local tests. They need no server. The rule and the function carry their own tests.

<!-- snippet: examples/sample-ops/rules/labour_cost/tests.yaml#L1-L11 -->
```
tests:
  - expect: 0
    input:
      hours: 0
      rate: 1200
    name: no hours
  - expect: 3600
    input:
      hours: 3
      rate: 1200
    name: three hours
```

   ```
   wb test
   ```

   The function check is a single line:

<!-- snippet: examples/sample-ops/functions/hours_plausible/index.js#L1-L1 -->
```
({ form }) => ({ ok: typeof form.labour_hours === 'number' && form.labour_hours >= 0 && form.labour_hours <= 24 })
```

7. A rule only takes effect from a date that is today or later. Set `effectiveFrom` in `rules/labour_cost/rule.yaml` (line 5) to today's date before you plan.

<!-- snippet: examples/sample-ops/rules/labour_cost/rule.yaml#L1-L19 -->
```
key: labour_cost
name: Labour cost
description: Hours times the hourly rate
kind: expression
effectiveFrom: "2026-01-01"
inputs:
  hours:
    required: true
    type: number
  rate:
    required: true
    type: currency
params: {}
output:
  type: currency
body:
  "*":
    - var: hours
    - var: rate
```

8. See what would change, then make a plan.

   ```
   wb diff --env dev
   wb plan --env dev
   ```

   The plan prints a plan id. Read the warnings and the blocked items before going on. Exit code 1 means blocked.

9. Apply needs a second person. A plan in a workspace with four eyes must be approved by a different admin, so ask one to approve it (see [the approval flow](../guides/approval-flow.md)). You cannot approve your own plan; the attempt is recorded but does not count. Then apply it.

   ```
   wb apply --env dev --plan <plan id>
   wb status --env dev
   wb verify --env dev
   ```

   `wb apply` without `--plan` makes the plan and exits 1 with the plan id, because it never approves for you.

## What to expect today

The complete Sample Ops package does not apply in one go on a fresh workspace. The plan is blocked by objects an API key may not create (roles, module and table grants), by schedules in a non-production environment, by rules whose `effectiveFrom` date is already past, and by some calculated columns, forms and emitters that need earlier objects in place. Apply a smaller slice first (the function, the rule and the work order workflow without grants, emitters and bindings), and grow it step by step. The guides list the details: [connect an API](../guides/connect-an-api.md), [add a report](../guides/add-a-report.md), [mask a column](../guides/mask-a-column.md), [workspace tests](../guides/workspace-tests.md).

Next: [Your first workflow](first-workflow.md). All guides are listed in [the guide index](../guides/README.md).
