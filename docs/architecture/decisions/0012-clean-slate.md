# 0012. Clean slate

Status: accepted

## Decision

Clean slate: the v2 migrations, seed and "a record is a workflow run" features were deleted; v3 migrations start fresh (D4, D5).

## Reason

Carrying the old model would have kept the engine in SQL and one table per run.
