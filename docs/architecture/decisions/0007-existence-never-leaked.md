# 0007. Existence is never leaked

Status: accepted

## Decision

Existence is never leaked: cross-tenant or unreadable targets return 404 `not_found`; every non-2xx body is `ErrorEnvelope {code, message, details?}` (02 §6).

## Reason

Predictable client handling; no probing for what exists.
