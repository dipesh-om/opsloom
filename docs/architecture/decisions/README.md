# Architecture decisions

The design decisions that shaped the platform, one page each. Code is the source of truth; these pages record why.

| Number | Title | Status |
| --- | --- | --- |
| 0001 | [A real Postgres table per builder table](0001-real-table-per-builder-table.md) | accepted |
| 0002 | [Thin database, thick service](0002-thin-database-thick-service.md) | accepted |
| 0003 | [The apps never hold the secret key or open Postgres connections](0003-apps-never-hold-secrets.md) | accepted |
| 0004 | [The server connects as wb_service and switches role per transaction](0004-service-role-switching.md) | accepted |
| 0005 | [Every tenant row has a non-null immutable workspace_id](0005-workspace-id-on-every-row.md) | accepted |
| 0006 | [Access is layered and enforced in one place](0006-layered-access.md) | accepted |
| 0007 | [Existence is never leaked](0007-existence-never-leaked.md) | accepted |
| 0008 | [Transitions run a 7-stage pipeline](0008-seven-stage-transition-pipeline.md) | accepted |
| 0009 | [Functions are pure sandboxed JavaScript](0009-sandboxed-pure-functions.md) | accepted |
| 0010 | [One type system for every boundary](0010-one-type-system.md) | accepted |
| 0011 | [Connectors this phase](0011-connectors-this-phase.md) | accepted |
| 0012 | [Clean slate](0012-clean-slate.md) | accepted |
| 0013 | [The exact-decimal rules engine](0013-exact-decimal-rules-engine.md) | accepted |
