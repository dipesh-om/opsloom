# 0006. Access is layered and enforced in one place

Status: accepted

## Decision

Access is layered: tenant isolation, RBAC, table access (actions, row scope, column permissions), workflow access, enforced by one `AccessService.effectiveAccess` (D9).

## Reason

One answer to "can they?" everywhere, including "view as" and "why can't they?".
