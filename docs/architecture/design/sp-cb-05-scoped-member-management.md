# Scoped member management (SP-CB-05): design

**Origin:** SP-CB-05 in the SaaS-parity register, requested by a downstream build ("a scoped admin can manage members inside their scope only"). The register text was not available to this lane, so the points below are the fail-closed reading; each one is listed as a decision at the end.

## Problem

A member who holds a custom role with `manage_members` can today change the roles, status, membership and password link of **every** non-admin member of the workspace. Only edits of `member`-typed attributes are confined to the caller's team (CE-A5 delegation). A hub or regional manager therefore cannot be given member management without being given it for everyone.

## Design

**Scope = the caller's team** along one `member`-typed attribute (for example `reports_to`): the members below the caller up to 10 levels deep (a member deeper than that is out of scope: fail closed), as `actor.team.<key>` already defines it, except that a **suspended member stays in scope** (otherwise a scoped admin could suspend someone and never reactivate them).

**Where the scope lives.** One new nullable column, `workspace_roles.member_scope` (an attribute key). `null` keeps today's behaviour: the role's `manage_members` covers the whole workspace. A role with `member_scope` set confines `manage_members` to that attribute's team. It is set through the existing role upsert (`memberScope`), needs `manage_members` in the role's permissions (else `validation_failed`), and must name an existing `member`-typed attribute (else `validation_failed`, reason `bad_member_scope`). No other table references it; if the attribute is later deleted or retyped the team is empty, so the role manages nobody (fail closed).

**Effective scope of a caller** (owner and admin are never scoped). Over the caller's held roles that grant `manage_members`: if any of them is unscoped the caller is unscoped (permissions are a union); otherwise the scope is the set of their `member_scope` keys, and a target is in scope when it is in the caller's team under **any** of those keys.

**Enforced on** every member-management route: `PATCH members/:id` (role keys, base role, attributes), `POST members/:id/status`, `DELETE members/:id` (removing someone else), `POST members/:id/password-reset-link`. A target outside the scope is `forbidden` (`target_outside_scope`), audited like the other denials (`@AuditDenied`). The caller is never in their own scope, so `self_edit` still applies. Order: permission, target exists, owner protected, admin rules, then scope (a target outside the scope is indistinguishable from other refusals; not found stays `not_found`).

**Anti-escalation.** A scoped caller:
- may hand out a `manage_members` role to a member or in an invitation only if that role is scoped to one of the caller's attributes, and may never make one a join default (every joiner would get it, outside the team);
- may not add `manage_members` to any role, remove it from one, change a role's `memberScope`, or delete a role that has it (such a role may be held outside the caller's team, and `member` is held by everyone); other edits to those roles are allowed;
- inviting someone with a `manage_members` role must place the invitee in the caller's team along **the granted role's own scope attribute** (`target_outside_scope` otherwise). Accept repeats both checks against the inviter's scope at that time (`not_grantable` if the inviter no longer holds a role carrying that scope key), and refuses any `manage_members` role when the inviter has been removed, exactly as when they are suspended (an invitation to a role without `manage_members` is unaffected).

Omitting `memberScope` keeps the stored scope while the role has `manage_members`; a role without it has no scope. A scope that is not changed is not re-validated, so a role whose attribute was deleted can still be renamed.

**Config as code.** A role file carries `memberScope` (absent = whole workspace). Export emits it, the diff shows a change on the role, and the role applier passes it to the same `upsertInTx`: a scope that fails the role rules fails the apply. Setting a scope is deferred until the package's own attributes exist (like a module grant); clearing one is not. Without this, export then apply would turn a scoped role into a whole-workspace manager role.

The member `attributes` rule of CE-A5 is unchanged and still runs after the scope check.

## Not in this slice

- Listing stays workspace-visible (`GET members`), as the Team screen documents; scoping what a scoped admin can *see* is a separate request.
- Ops UI: the role dialog field for `memberScope` is a follow-up; the API and docs are in this PR.

## Decisions taken (fail-closed defaults)

| Question | Default |
| --- | --- |
| What is "scope"? | The caller's team along a member attribute chosen on the role |
| Scoped and unscoped role both grant `manage_members` | Unscoped wins (union of permissions) |
| Suspended team member | In scope |
| Deleted or retyped scope attribute | Role manages nobody |
| Existing roles | Unchanged (`member_scope` null) |
