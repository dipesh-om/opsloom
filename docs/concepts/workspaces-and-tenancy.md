# Workspaces and tenancy

## What it is

A workspace is a tenant. It is the unit that keeps one team's tables, rows and workflows apart from another team's.

Every workspace has an immutable key. The key names the Postgres schema that holds its generated tables, `data_<key>`.

## How it works

The diagram shows one request from the caller to the data.

[Open the diagram](diagrams/workspaces-and-tenancy.html)

1. The caller puts the workspace in the route. The tenant guard finds it and checks that the caller is a member.
2. Keys, system callers and break-glass access are handled separately. Each is tied to one workspace.
3. The guard builds a request context. It holds the workspace id, the roles and the member attributes.
4. The database service opens one transaction as the `wb_app` role and sets the workspace and the actor on it.
5. Postgres row-level security then filters every query. The `tenant_wall` policy asks whether the caller is a member, so the shared design tables only return this workspace's rows.
6. Design changes take a different path. They run as the `wb_ddl` role inside the workspace's own schema.

Two walls protect the data. The service sets the context, and Postgres enforces it.

## In Sample Ops

Filled in Task 25.

## Limits

- The diagram does not draw read-replica routing. The database service has it, but this page does not describe it.
- The key is derived once, when the workspace is created. It does not change after that.
- Break-glass access is described only as tied to one workspace. See the deep dive for the rules.

## Go deeper

- Feature reference: [Tenancy](../reference/features/tenancy.md)
- Architecture: [Tenancy and access](../architecture/deep-dives/tenancy-and-access.md)
- Atlas L3 page: added in Task 14-24
