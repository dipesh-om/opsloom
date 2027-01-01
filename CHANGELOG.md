# Changelog

All notable changes to this project are documented in this file. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## Unreleased

### Added

- Visual workflow builder with state machines, transitions, emitters and invokers (manual, webhook, schedule, event).
- Ops panel with grids, saved views, record pages, actions, comments and attachments.
- Multi-tenant workspaces on Postgres 17 with row-level security, custom roles, scoped grants and field masking.
- Typed tables and columns, forms with server-checked logic, rules, sandboxed functions and reports.
- Connectors and inflow syncs, a double-entry ledger and payment integrations.
- Config as code: the `wb` CLI plans and applies workspace files, with named environments.
- BullMQ jobs fed by a transactional outbox, and realtime updates over socket.io.
- Documentation tree under `docs/` and checks that keep docs and diagrams in step with code.
