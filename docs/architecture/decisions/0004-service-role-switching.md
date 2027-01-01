# 0004. The server connects as wb_service and switches role per transaction

Status: accepted

## Decision

The server connects as `wb_service` and switches per transaction to `wb_app` (RLS applies) or `wb_ddl` (user-table schema only); DDL runs on its own session-mode pool (Rev 7b F3).

## Reason

Only `set local` leaves no state on a reused connection; DDL needs a session.
