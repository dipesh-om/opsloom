# Access and masking

## What it is

Access decides who can see which rows and which columns. Masking hides the value of a column but keeps the cell visible.

Roles come from workspace membership. Grants attach those roles to tables, modules and columns.

## How it works

The diagram has three lanes: decide, read and reveal.

[Open the diagram](diagrams/access-and-masking.html)

**Decide.**

1. The server loads the caller's role keys from membership.
2. It loads the grants for the table, the module and the columns.
3. It combines the roles. Owners and the system (engine) caller get full access; API keys and break-glass have their own rules.
4. It builds a row scope, which is a SQL condition for the rows the caller may see.
5. It sets a level for each column. The levels are hidden, read, edit and masked. The highest level across the caller's roles wins.

**Read.**

1. The row query adds the view scope as a filter.
2. Masks are applied per row. A workflow state can lock a column and hide it too.
3. A masked cell shows a masked value. It never shows the raw one.

**Reveal.**

1. A person who may unmask asks again for one value.
2. The server runs the permission checks: the unmask permission, two-factor and limits.
3. It asks for a reason and writes the audit entry first.
4. Only if the audit is saved does it return the plain value, for one cell.

## In Sample Ops

The Sample Ops package (`examples/sample-ops`) gives technicians the rows of their own region and hides some columns. The access settings page lists the roles and what each may see.

![The access settings of the Sample Ops workspace](../assets/shots/builder-access.png)

## Limits

- Only some column types can be masked. A masked level on any other column becomes hidden.
- A status column or a system column is capped at read. It cannot reach edit.
- Reveal returns one cell at a time. There is no bulk reveal in the diagram.

## Go deeper

- Feature reference: [Access](../reference/features/access.md), [Rows](../reference/features/rows.md) and [Security](../reference/features/security.md)
- Architecture: [Tenancy and access](../architecture/deep-dives/tenancy-and-access.md)
- Atlas L3 page: added in Task 14-24
