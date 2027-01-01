# Known product gaps found by deleted journeys



## Product gaps found by journeys deleted in PUB Task 1 (14 Dec 2026)

The journeys that found these (`engine/settlement`, `engine/take-action`) were deleted; the history keeps them. The gaps are product behaviour, not seed gaps, and stay open until someone fixes them or rules them out:

| Found by (deleted) | Test (prefix) | Class | Symptom | Owner |
|---|---|---|---|---|
| engine/settlement.e2e.ts | completion posts once | PRODUCT | stored emi_plans.outstanding is not reduced at settlement completion (expects 2500, stored 3000) | Seed workflows (money) |
| engine/take-action.e2e.ts | DB-enforced exclusivity | PRODUCT | slot race loser gets 422 invalid_values (slot_day), not 409 duplicate_key naming the slot | Product (D/A) |
| engine/take-action.e2e.ts | the connector post-action | PRODUCT | erp_create completes but vendors.erp_id stays null | Product (D/A) |
