# 0009. Functions are pure sandboxed JavaScript

Status: accepted

## Decision

Functions are pure sandboxed JS (QuickJS/WASM), typed, versioned and pinned; data enters only through declared bindings resolved as the acting user (D11, D12).

## Reason

Deterministic, safe to run user code, and a function can never see more than its caller.
