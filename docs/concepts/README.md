# Concepts

Short explanations of how the main parts of the platform work. Read them in this order.

1. [Workspaces and tenancy](workspaces-and-tenancy.md): a workspace is a tenant, kept apart by the service and by Postgres.
2. [Tables and columns](tables-and-columns.md): designers define tables that become real Postgres tables.
3. [Access and masking](access-and-masking.md): roles, grants and masks decide who sees which rows and fields.
4. [Workflows and transitions](workflows-and-transitions.md): a state machine whose transitions run atomically.
5. [Forms](forms.md): forms collect input with conditional logic that the server re-checks.
6. [Rules](rules.md): rules compute and validate values from JSONLogic expressions.
7. [Functions](functions.md): sandboxed functions run custom code behind audited bindings.
8. [Reports](reports.md): declarative definitions compiled to queries and built in the background.
9. [Connectors and inflow](connectors-and-inflow.md): connectors pull external data into tables.
10. [Ledger and payments](ledger-and-payments.md): a double-entry ledger records money movement.
11. [Environments](environments.md): environment files point the CLI at a stack and guard against unsafe targets.
12. [Config as code](config-as-code.md): a workspace is described in files that the `wb` CLI plans and applies.

Pages 9 to 12 are still stubs.
