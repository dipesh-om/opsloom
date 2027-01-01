# 0008. Transitions run a 7-stage pipeline

Status: accepted

## Decision

Transitions run a 7-stage pipeline: access, input, named checks, pre-transition API checks, commit, post-actions, timers and waits (D10).

## Reason

External calls never happen inside the database transaction (three-phase jobs, Rev 7 H1); a failed check blocks the commit, a failed post-action is retried.
