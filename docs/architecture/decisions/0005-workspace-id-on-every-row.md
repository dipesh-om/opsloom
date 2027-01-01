# 0005. Every tenant row has a non-null immutable workspace_id

Status: accepted

## Decision

Every tenant row has a non-null immutable `workspace_id`; PKs, uniques and FKs lead with it; ids are UUIDv7; no global sequences; global tables are few and named (D14).

## Reason

The tenant wall is checkable by lint; the schema can be sharded later; no cross-tenant FK can exist.
