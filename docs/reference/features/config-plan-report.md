# Config plan report and leak guard

`renderPlanReport(plan)` (`apps/server/src/modules/config/plan/report-markdown.ts`) turns a `PlanDTO` into deterministic markdown. It carries **counts and record keys only** (`car_drop #48213`), never a field value.

## Sections (in order)
1. Summary line: adds, changes, renames, removes (from `plan.changes`); blocks, warns (from findings).
2. **Blocks** table, then 3. **Warns** table. Columns: object, code, message, count, record keys. Findings are sorted by objectId, code, check, message. Empty sections print `none`.
4. **Replay and live state**: per workflow, from findings `replay` and `live_state` with objectId `workflow:<key>` and `count`.
5. **Access changes**: findings with check `access`, plus plan changes whose kind contains `access` (op, kind, key only).
6. **Schedules**: findings with check `schedule` (objectId `invoker:<key>`); the message carries the next runs as ISO text.
7. **New webhook invokers**: findings with check `webhook` (objectId `invoker:<key>`). Only the key is shown, never the message, a URL or a token.

Unknown checks appear in Blocks / Warns only. The convention is also documented at the top of `report-markdown.ts` for the check authors.

## Shadow checks: finding codes and budgets
Three checks run the package against the workspace's rows and history. Their findings are counts and record keys only. A case that was not judged is never `safe`: it warns, or blocks when nothing could be checked.

| Check | Code | Verdict | Meaning |
| --- | --- | --- | --- |
| live_state | `state_removed_with_records` | blocks | a state the package removes while running records are in it (count, record keys) |
| live_state | `transition_errors` | blocks | a transition out of a state that would fail on records now in it (rule error): "N of M records", record keys |
| live_state | `live_state_capped` | warns | a state holds more than 2,000 records: the newest 2,000 were judged |
| live_state | `live_state_not_judged` | warns | the time limit was reached before every state was read |
| replay | `replay_same` | safe | moves that end as they did, with every stage run |
| replay | `replay_partial` | warns | moves that matched, but a function check or transform (or a check on an unrecorded call) is not run by a replay |
| replay | `replay_changed` | warns | moves that would end differently, by stage, with record keys |
| replay | `replay_errors` | blocks | moves a stage could not be evaluated for (rule error, check that could not run, timeout) |
| replay | `replay_skipped_write_call` | warns | moves not replayed: a pre-call that is not read-only |
| replay | `replay_skipped_no_row` | warns | moves not replayed: the record can no longer be read |
| replay | `replay_skipped_row_history` | warns | moves not replayed: the record changed too often afterwards to be rebuilt |
| replay | `replay_not_judged` | warns | the time limit ended before the workflow, or the rest of it, was judged |
| replay | `replay_capped` | safe | `--replay` above the maximum was lowered |
| rules impact | `rule_impact_same`, `rule_impact_changed` | safe, warns | rows that compute the same, and rows that compute differently |
| rules impact | `rule_impact_new_value` | warns | rows the current version cannot compute (none in force on their date, or an error) that the new version computes |
| rules impact | `rule_impact_failing_before` | safe | rows neither version computes |
| rules impact | `rule_impact_errors` | blocks | rows the new version cannot compute and the current one could |
| rules impact | `rule_impact_unmapped` | blocks | rows with a required input no column feeds in the new version (the current one could) |
| rules impact | `rule_impact_unmapped_before` | safe | rows neither version can map |
| rules impact | `rule_impact_no_date` | warns | rows with no valid date to pick a version by |
| rules impact | `rule_impact_pinned` | safe | columns pinned to a version the workspace holds, with the pin unchanged: a rule change does not reach them |
| rules impact | `rule_impact_pin_unverified` | warns | columns whose pin the plan adds or changes, or names a version the workspace does not hold (or the plan publishes): not compared, never safe |
| rules impact | `rule_impact_new_column` | warns | a calculated column added to a table that holds rows: those rows are computed once applied, and what they get is not compared |
| rules impact | `rule_impact_skipped_code`, `rule_impact_not_measured`, `rule_impact_partial` | warns | a rule of kind `code`, a rule or rows the time limit left out |
| functions re-run | `function_rerun_same`, `_changed`, `_errors`, `_failing_before` | safe, warns, blocks, safe | results of the new code against the current code on the inputs of the tests |
| functions re-run | `function_rerun_no_inputs` | warns | the function holds no test input: it was not run |
| functions re-run | `function_rerun_partial` | warns | the time limit ended before every input ran |
| functions re-run | `could_not_check` | blocks | no sandbox, one side holds no code for the function, or the limit ended before it ran |

For each check the counts of its findings add up to the rows or moves it read, apart from the `partial`, `not_judged` and `not_measured` codes, which count what was left out.

### Budgets
| Limit | Value |
| --- | --- |
| replay time per plan | 20 s |
| rules impact time per plan | 20 s |
| functions re-run time per plan | 30 s |
| cancel time of each read | 15 s |
| replayed moves per workflow | 200 by default, at most 1000 (`--replay`) |
| rows per rule impact | the first 1000 rows of each table |
| inputs per function re-run | 50 |
| each of the rules impact and the replay at apply | 4 s |

### At apply
The apply runs the data checks, the secret-name check, the rules impact and the replay again, under its lock and on the state it reads: a row written or a move made since the plan can make the new rules fail. A blocking finding that stands refuses the apply with `plan_blocked` (a dev environment may accept it by code, as for the data checks). The functions re-run is not repeated: it reads the package's own tests. A budget spent at apply leaves cases unjudged and only warns.

## The access check (`checks/access.check.ts`)

One `warns` finding per role/table/column whose column level changes (`access_gain`, `access_loss`, object `column:<table>.<column>`), `unmask_lost` (warns) when a role can no longer reveal a masked column, and `unmask_widened` (blocks) when a role gains that ability (it does not block when the role already held `unmask_data` and saw the column in the clear, which is a narrowing, nor for a table new to the workspace).

**Beyond the matrix.** Seven more sets are compared as items, and each produces a `warns` finding (`access_gain` / `access_loss`) naming only keys, never an expression: table actions beyond view/edit (`create`, `delete`, `comment`, `assign`, `export`, `manage`), role permissions other than `unmask_data`, workflow `access.grants` flags, transition `allowedRoles`, and `settings.defaultRoleKeys` (a grant added is a gain, removed a loss); row scopes on grants, transition `hubScope`, a role's `memberScope` and workflow `stateLocks` (a restriction removed is a gain, added a loss; a scope or hub scope whose expression changes is reported as a gain without comparing the expressions, a lock moving from `hidden` to `read` is a gain). Renames of roles, tables, workflows and transitions are followed, so a pure rename reports nothing. These findings never block: only a new reveal ability does.

## Caps
Record keys: sorted, 20 per finding, then `… and N more`; each key 100 characters. Free-text cells: 500 characters (counted in code points). In a cell, newlines become spaces and backslash, pipe, backtick, `<`, `>`, `[`, `]`, `(` and `)` are backslash-escaped, so no link, image, html or code span can render (a redaction marker therefore shows as `\[redacted\]` in the raw markdown).

## Leak guard (`leak-guard.ts`)
`redactReportText` runs on every free-text cell and record key as defence in depth. It replaces URLs, email addresses, `Bearer`/`Basic` credentials, prefixed secrets (`sk_`, `whsec_`, ...), uuids, `key=value` secrets (`password`, `token`, `secret`, `api_key`, `auth`, `key`: the value only), phone-like digit runs (10+ digits, extended over the alphanumeric word around them, so `tel9000000008` and long digit or hex runs go whole; real calendar dates, `INV-2026-10-0001` references and epoch numbers are left alone) and secret-shaped tokens (hex of 24+ characters, lowercase-and-digit runs of 32+, mixed-case-and-digit high-entropy runs) with `[redacted]`. Identifier-like names made of words (`Car_Drop_Hub_Lead_Access_V2`, `tableAccessCarDropHub2Fields`) are kept. Arabic-Indic and fullwidth digits and the fullwidth `@` are normalised to ASCII before matching. All patterns are bounded or single linear scans, so cost is linear in the input.

### Not detected
The guard matches shapes, not meaning. It does not detect personal names or other prose, obfuscated emails (`john at example dot com`), digits spelled in words, other non-ASCII digits or `@` look-alikes, short or word-like secrets, or phone numbers under 10 digits. The real protection is that reports carry counts and record keys only; the seeded-value tests prove it for the outputs they cover.

`findLeaks(text, seeds)` returns `seed#<index>` labels (never the value) for known seeded values found case-insensitively; `assertNoLeaks({label: text}, seeds)` throws naming only the label and index. Empty seeds are ignored. A phone-like seed also matches with spaces, dashes, dots, brackets and `+` stripped on both sides. The report unit tests (`report-markdown.spec.ts`) use them on the report markdown only. The integration leak spec (`config_leak.int-spec.ts`), which is meant to grep every output (deployment rows, CLI, API) for seeded values, is PENDING Task 18 and does not exist yet; until it lands, only the report markdown is covered by a seeded-value test.

## The provisional check (`checks/provisional.check.ts`, SP-REQ-2)

A config-data table with a `checkbox` column keyed `provisional` can tag its catalogue rows as provisional (not final). When the plan changes that table's rows, one finding `provisional_rows` (object `rows:<table>`) lists the row keys and the count of rows with `provisional: true`, never a value. It `warns` in a dev environment (`dev` or `development`) and `blocks` in any other, where only `drift` can be accepted. No schema or migration change: the tag is a column convention. Defaults taken: a tagged row blocks outside dev; a table without the column, or an unchanged rows file, reports nothing.
