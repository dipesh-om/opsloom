# Tables and columns

## What it is

A designer defines a table and its typed columns. The server stores that design as records, then creates a real Postgres table in the workspace's data schema.

So a table in the product is also a table in Postgres.

## How it works

The diagram follows one design change from request to stored table.

[Open the diagram](diagrams/tables-and-columns.html)

1. The designer sends a table or column request.
2. The shape rules check the body. They check the column type and the key pattern.
3. The service checks that the caller holds the `manage_tables` permission.
4. The service writes the design records: the table row and the column rows.
5. The DDL builder turns the stored definition into SQL text.
6. The DDL executor runs that SQL as `wb_ddl`, in the workspace's `data_<key>` schema.
7. In the same transaction, the service writes an audit entry. On a column add, it also raises the schema version.

Because all of this is one transaction, a failure undoes the records and the table together.

## In Sample Ops

Filled in Task 25.

## Limits

- Edges in the diagram carry no source citations. Only the boxes do.
- Adding a column can defer an index build to a background `build_index` job. This page does not confirm when that job runs.
- Column types come from a fixed list in the shared types package. The page does not list them. See the reference.

## Go deeper

- Feature reference: [Tables](../reference/features/tables.md) and [Data model](../reference/features/data-model.md)
- Architecture: [Tables and query](../architecture/deep-dives/tables-and-query.md)
- Atlas L3 page: added in Task 14-24
