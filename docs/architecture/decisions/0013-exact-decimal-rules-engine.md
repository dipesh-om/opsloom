# 0013. The exact-decimal rules engine

Status: accepted

## Decision

The exact-decimal rules engine (#41) is built: `@wb/logic` (legacy and strict modes) plus `RulesModule`. It was built beside the old evaluator; after the human approved the compatibility report (2026-10-03) `@wb/forms/logic` and workflow conditions run on `@wb/logic` legacy mode (Task 66, old evaluator frozen as an oracle), and Inflow filters keep `json-logic-js` until the D4 `--db` check. See `docs/reference/features/rules.md`.

## Reason

Money needs exact decimals, but switching silently could change today's answers; each switch waited for a report the human approved.
