Code is the source of truth; details per feature are in `docs/reference/features/tenancy.md` and `docs/reference/features/access.md`.

# Tenancy and access

A workspace is the tenant. Four layers decide what a caller can do, in this order: tenant isolation, role permissions (RBAC), table access (actions, row scope, column levels), workflow access. Why layers: each answers a different question and fails closed on its own, so a bug in one does not open the others. See decisions (internal decision log).

## Tenant isolation

- `wb_service` is the only database login. Per transaction it switches to `wb_app` (RLS applies) or `wb_ddl` (owns the `data_<ws key>` schemas). The wrappers are in `apps/server/src/db/db.service.ts`: `withUser`, `withTenant`, `withWorker`, `withDdl`. Claims enter with `set_config(..., true)`, so they die with the transaction.
- The RLS policy `tenant_wall` is `private.is_member(workspace_id)` on every tenant table. Even a service bug that skips a check reads nothing from another workspace. Why both service checks and RLS: [decisions](../decisions/README.md).
- `JwtGuard` (`apps/server/src/modules/auth/jwt.guard.ts`) verifies ES256 tokens through JWKS and refuses anonymous tokens. `TenantGuard` (`apps/server/src/modules/tenant/tenant.guard.ts`) resolves the target workspace through the security-definer functions `private.resolve_workspace` and `private.entity_workspace`.
- An unknown id and an id in someone else's workspace both answer 404, never 403, so ids cannot be probed. A suspended member answers 403 `suspended`; elsewhere a suspended member counts as a non-member.
- A `system` actor (HS256 `x-wb-internal` token) is confined to the workspace named in its token.

## Workspaces, roles, members

- Slug rules and creation live in `apps/server/src/modules/workspace/slug.ts` and `workspaces.service.ts`. Creation is one transaction including the `data_<ws key>` schema, so there is no half-created tenant. Ownership transfers explicitly; the owner cannot be removed.
- Roles are per workspace and hold a set of the 19 permission keys (`PERMISSION_KEYS` in `packages/types/src/permissions.ts`, labels in `PERMISSION_INFO` in `packages/core/src/permissions.ts`; `permission.service.ts` serves them). A member's rights are the union of their roles.
- Anti-escalation rules 1-7 are in `apps/server/src/modules/workspace/rbac.ts` and are unit-tested in `rbac.spec.ts`. Together they mean nobody can grant, edit or assign what they do not hold, and nobody can touch the owner. Rule 2 is applied to the union of the current and the requested permissions (human decision, decisions (internal decision log)), so a role edit cannot be used to keep a permission while adding another.
- Invitations (`invitations.service.ts`, `invite-token.ts`): the token is stored as sha256, expires in 7 days, and acceptance needs a confirmed auth email that matches. Accepting never lifts a suspension. The mailer uses a separate anon-client (no session) and tokens are redacted from logs.
- The only audit writer is `AuditService.write`, inside the caller's transaction, with `scrubAuditData`. Refusals are recorded by the `@AuditDenied` interceptor; `@RequirePermission` is an interceptor for the same reason (it must see the denial).

## Table access

`AccessService.effectiveAccess` (`apps/server/src/modules/access/access.service.ts`) is the single entry point. Every read, write, export, search and realtime authorization goes through it.

- Owner has everything. Otherwise the union over the member's roles: the most permissive actions, the OR of row scopes, the highest column level per column.
- A table grant fully replaces the module default for that role (no per-field merge), so a grant is readable on its own.
- Workflow, inflow and system actors get full access with `canManage` false. State locks still apply to them.
- Column levels: `hidden`, `read`, `edit`. Status and system columns are capped at `read`. A role without the `view` action has every column hidden.
- `assertRow` checks in the order `not_found`, `forbidden`, `row_scope`. Why this order: a row the caller cannot see must not reveal itself through a different action's error.
- Hidden columns, 404 no-leak and the fail-closed contract: see [security](security.md#fail-closed-hidden-columns).

## Row scopes and attributes

- A row scope is JSONLogic. `compileScope` (`apps/server/src/modules/access/scope/compile.ts`) turns it into parameterized SQL on alias `r`; `evalScope` (`apps/server/src/modules/access/scope/evaluate.ts`) is the specification and the 27 `SCOPE_CASES` prove the SQL and the evaluator agree. Why two implementations: the evaluator checks single rows (write paths, workflow access), the SQL filters lists, and a parity suite catches drift.
- `validateScope` is stricter than the compiler: unknown attribute, attribute type against the compared field, and literal shape are rejected at save time. Negation compiles to `is not true`, so null is not a leak. One level of link traversal is supported; anything else is refused with `scope_not_compilable`.
- Attributes are per-member values a scope compares against (`apps/server/src/modules/workspace/attributes.service.ts`).
  - Option A: free text codes, compared like `row.hub.code`.
  - Option B: a select or multi_select attribute sourced from a table. It holds row ids (uuid) and fits only uuid targets of the source table. Values are checked against live rows of the same workspace (`bad_attributes`). Changing the type or source, or deleting a referenced row, is refused with `attribute_in_use`. The UI shows labels, never raw ids.
  Why B exists: codes drift from the data; ids stay valid when a label is renamed.
- Owner and admin bypass scopes. Access managers can still grant to roles they do not hold (rule 7, accepted, see [security](security.md#accepted-risks)).
- `explain` (`explain.service.ts`) answers "why can this member do this" and powers the builder's View as; see [builder-ui](builder-ui.md).

## Platform roles and break-glass

Built: the `PlatformModule` (`apps/server/src/modules/platform/`, routes under `/v1/platform/...`) and the admin console app (`apps/admin`, port 3005). The plan is the internal design notes; the platform service reference is `docs/reference/features/platform.md`.

- Three fixed roles: `platform_viewer`, `platform_admin`, `platform_owner`. Their permission keys are a separate set from the workspace keys. A platform role grants no membership and no data access.
- A separate `PlatformGuard` serves `/v1/platform/...` and never sets a workspace on the request. The first owner is created out of band by a script with database credentials, so no HTTP route can mint one.
- No implicit workspace data access. Why: a stolen platform session must yield metadata and controls, not every tenant's rows. Viewers see counts, status, quotas and job metadata only.
- Break-glass is the only way in: an explicit, reasoned, time-limited (15-240 minutes), read-only grant held by one admin. The workspace is notified, sees the grant in its audit and can revoke it. It is enforced in three places: `TenantGuard`, `AccessService` (view-only branch) and the Postgres `private.is_member` function. Hidden columns stay hidden unless the workspace owner approves `includeHidden`.
- Workspace lifecycle: suspend, resume, quotas, and delete (owner only, suspend first, 7-day grace). Platform audit is append-only.
- Decisions: decisions (internal decision log).
