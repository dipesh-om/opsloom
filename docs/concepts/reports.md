# Reports

## What it is

A report answers "how many" and "how much, grouped by" questions without running them against the live row tables each time.

A report is a saved definition: a source table, dimensions to group by, measures to add up, and optional joins. The platform turns it into one SQL query, builds the result into a stored table in the background, and serves reads from a view over that table.

## How it works

The diagram has five stages: define, compile, build, store and read.

[Open the diagram](diagrams/reports.html)

1. A designer saves a definition and asks for a build.
2. The server resolves the definition. Table and column keys become ids. It refuses a table the caller cannot view and a column the caller cannot see. It also computes a hash of the parts that shape the SQL.
3. The compiler turns the definition into one `SELECT ... GROUP BY` statement. It checks the limits and reads only tables from the workspace's own schema.
4. The server asks the database for a row estimate. If the estimate is above the row cap, the build is refused at once.
5. If the size is fine, the server writes a refresh row and queues a `build_report` job.
6. A background worker picks up the job. It locks the report, compiles again, creates the new table with no data, fills it under the workspace's report lock, then swaps it in within one transaction.
7. The swap writes the live definition, the hash and the status `ready` on the report record. Until the swap, readers keep getting the old data.
8. A read first goes through the access check: a grant on the report, view rights on every table it reads, the status, and any row scope or small-group rule for that reader.
9. The reader then filters, sorts and pages the built rows through a view that only workspace members can use. It can also roll rows up or open one group.
10. If the report was rebuilt while the read ran, the read is repeated or refused. A rows page or a CSV export goes back to the caller.

## In Sample Ops

The package defines two reports, `work_orders_by_region` and `sla_breaches`. Designers manage them from the reports list, where each report shows its status.

![The reports of the Sample Ops workspace in the builder](../assets/shots/builder-report.png)

## Limits

- A report has up to 8 dimensions, 20 measures and 5 joins. The row cap is checked from the database's estimate, not an exact count.
- Reports are off until a workspace turns the reports setting on.
- Results are only as fresh as the last build or refresh. A report that has never built cannot be read.
- Some reads are refused: a column the reader cannot see, or a row scope the report's dimensions cannot decide.
- Distinct counts do not add up in a rollup, so they show as blank there.

## Go deeper

- Feature reference: [Reports](../reference/features/reports.md)
- Architecture: [Tables and query](../architecture/deep-dives/tables-and-query.md)
- Atlas L3 page: added in Task 14-24
