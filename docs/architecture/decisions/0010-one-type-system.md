# 0010. One type system for every boundary

Status: accepted

## Decision

One type system (JSON Schema plus `x-wb-type`) for every boundary, in `packages/types` (D13).

## Reason

Forms, functions, columns and API agree on what a value is; mismatches fail as `type_mismatch` at publish time.
