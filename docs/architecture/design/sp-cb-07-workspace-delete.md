# SP-CB-07: the owner deletes a workspace

Status: design for review (security-sensitive). Builds on the platform lifecycle (`suspended` / `deleting`, `platform.purge_workspace`) that already exists; nothing there changes.

## What exists, what is missing

- `workspaces.status` is `active | suspended | deleting`. A `deleting` workspace is already invisible: `tenant.service.ts` answers 404 for every member, API key, realtime and executor call. `workspaces_lifecycle_guard` lets only the table owner or a superuser change `status` and `purge_after`, so a normal tenant role cannot.
- A platform operator (`platform_owner`) can suspend, delete (type the slug, grace `WORKSPACE_PURGE_GRACE`) and restore. The purge job (`platform.purge_workspace`) removes Storage, the data schema, the big tables, the database role and the workspace row once `purge_after` has passed, and leaves a platform tombstone.
- Missing: the workspace **owner** has no way to delete their own workspace. This item adds it.

## Decisions

| Question | Decision |
|---|---|
| Who may delete | The **owner** only (`workspaces.owner_id = caller` and an active `owner` membership), signed in as a user. Admin, member, anyone with `manage_workspace`, an API key and a non-member are refused. Owner-only is checked again inside the SQL helper, not only in the service. |
| Endpoint | `POST /v1/workspaces/:ws/delete` with `{ confirmKey, reason? }` → 200 `{ id, status: 'deleting' }`. A POST with a body, not `DELETE`, so the confirmation always travels with it. |
| Confirmation | `confirmKey` must equal the workspace `key` (immutable, shown in settings; the slug can change). Wrong or missing → `422 confirmation_mismatch`, nothing changes; a wrong one is audited as a platform row `denied.workspace.owner_delete` (`reason: confirmation_mismatch`, repeats counted per workspace; what was typed is never stored). The workspace `audit_log` is purged with the workspace, so the denied row lives on the platform side. |
| Soft or immediate | **Soft.** One transaction sets `status = 'deleting'`. From that commit the workspace is unusable for everyone (404), including the owner. No data is removed by the request. |
| Purge | The existing purge job, **off by default for owner deletes**: `purge_after` is `infinity` unless `WORKSPACE_OWNER_DELETE_RETENTION` (a duration, at most 10 years, unset = never) is set, then `now() + retention`. The SQL helper raises any caller-supplied retention to at least one day, so a direct caller cannot schedule an immediate purge. The platform operator can still start a purge: restore (→ suspended) then the existing platform delete with its own grace. |
| Blocked while | Refused with `409` and a `reason`: `workspace_not_active` (platform-suspended or already deleting), `runs_active` (any `workflow_runs` row `running`; the owner cancels or waits). Fail-closed: a stuck run blocks the delete until cancelled. |
| API keys | All active keys of the workspace are revoked in the same transaction (`revoked_reason = 'workspace_deleted'`, `revoked_by` = owner), so a later restore does not bring them back. |
| Sessions | Not revoked. A session belongs to a user and is shared by all their workspaces; revoking it would sign the owner and others out of unrelated workspaces. Access is cut by the status instead: every HTTP call, the realtime room check and the public automation webhook answer 404 for a `deleting` workspace, and `RealtimeAccess.recheck(ws)` runs right after the commit so open sockets leave the `ws:<id>:*` rooms at once (not at the 5-minute sweep). *Deviation from the default ("sessions revoked"), see questions.* |
| Members, invitations | Members kept as data until the purge (a restore needs them). Pending invitations are revoked in the same transaction. Domain auto-join (`private.joinable_workspaces()`, `private.can_join()`) only considers `active` workspaces, so a deleted one is neither listed nor joinable. |
| Secrets, files, schedules, jobs | Kept until the purge. Reachable only through the tenant gate, which answers 404. A test proves no new run starts and no endpoint serves them; the public automation webhook (`private.webhook_invoker`) answers 404 for a `deleting` workspace. **Finding, not fixed here (no drain):** jobs already relayed or in flight at the moment of the delete keep running (sends, payment links, connector calls); the job runner does not re-check the workspace status before external effects, and a run inserted concurrently with the delete is not seen by the `runs_active` check. Follow-up: a status re-check in the runner before external effects. The purge job deletes them. |
| Audit that survives | One platform audit row `workspace.owner_delete` (actor, workspace id, key, slug, member count, revoked key count, reason) through `private.platform_audit`, and the workspace-side `audit_log` row of the same action. The platform row has no foreign key to workspaces and outlives the purge. A non-owner's refusal is audited as `denied` in the workspace log like `workspace.transfer` (route interceptor); a wrong confirmation by the owner also gets the platform row above. No names, emails or record values in `data`. |
| Undo | Not by the owner (the workspace is hidden). A platform operator restores with the existing `POST /platform/workspaces/:id/restore` while `purge_after` is ahead; it lands in `suspended` and is resumed there. Documented in the runbook line. |
| Refusal order | auth (401) → not a member (404) → platform-suspended workspace (403 `workspace_suspended`, from the tenant gate, owners included; the route is not `@AllowWhenSuspended`, fail closed) → not the owner (403 `forbidden`, audited denied) → confirmation (422) → state (409, only reachable by a race or a direct helper call for `workspace_not_active`). Nothing is revealed to a non-member. |

## Schema (baseline only)

One `SECURITY DEFINER` function, `private.owner_delete_workspace(p_ws uuid, p_confirm_key text, p_retention interval, p_reason text) returns jsonb`, granted to `wb_app`, no new table or column:

1. caller from `auth.uid()` must be an active `owner` member and `workspaces.owner_id`, else `PT403 forbidden`;
2. locks the workspace row; `key <> p_confirm_key` → `22023 confirmation_mismatch`; `status <> 'active'` → `PT409 workspace_not_active`; a `running` `workflow_runs` row → `PT409 runs_active`;
3. revokes active API keys; sets `status = 'deleting'`, `status_reason`, `status_changed_at/by`, `purge_after` (`infinity` when `p_retention` is null);
4. writes the platform audit row and returns `{ revokedKeys }`.

It is the only door: the lifecycle guard stays platform-only for direct updates. Regenerated with `scripts/db-baseline.mjs` (`--check` must be clean); no migration file.

## Tests (failing first)

Integration, `[workspaces] owner delete`: owner deletes, then the workspace 404s for the owner and members, keys are revoked and refused, data rows remain (soft); other workspace untouched (member lists, rows, keys); admin 403, member 403, `manage_workspace` holder 403, non-member 404, API key refused, no token 401; wrong/missing key 422 and unchanged; running run → 409 `runs_active`; platform-suspended → 409; second delete 404; audit rows present and carrying no PII; purge not due (`infinity`) and the job leaves it; operator restore works. Unit: request schema, retention env parsing.

## Questions and defaults taken

1. Revoke sessions? Default taken: no (they are per user across workspaces); the status cuts access. Revoking all API keys is done.
2. Purge off by default? Default taken: yes, `purge_after = infinity` until `WORKSPACE_OWNER_DELETE_RETENTION` is set or an operator schedules it.
3. Active runs: block (409) rather than cancel them for the owner. Fail-closed.
4. Sessions: not revoked, status-based 404 instead (see the table); realtime rooms are re-checked at once.
5. Platform-suspended workspace: the owner cannot delete it (403 from the gate). Fail closed; an operator resumes or deletes it.
6. No owner-side undo or UI in this PR (server and API only); a console button is a follow-up.

## Known limits (info, recorded in the PR)

Signed URLs issued before the delete live until their TTL. Third-party connector tokens are not revoked at the provider. `platform_system_counts.purge_pending` flags owner-deleted workspaces (purge `infinity`) forever. Nobody is notified of the delete. No step-up/MFA beyond the signed-in owner and the typed key. A stuck `running` run blocks the delete (fail closed).

## Follow-ups after the merge (FU366X)

- `private.can_join` now needs an `active` workspace in the invitation branch too, so an invitation that lands after the delete (the helper revoked the pending ones) cannot be accepted. `find_invitation` is a plain token lookup and stays unchanged.
- The Inflow OAuth callback refuses a workspace that is not `active` in its first (gate) transaction, before the nonce is burnt and before the code exchange (fallback redirect, nothing revealed); the token store step re-checks under a share lock.
- The automation webhook re-checks the workspace status in the write transaction (share lock, 404 for `deleting`), so a delete that commits between the invoker lookup and the write is seen. Remaining window: a delete that commits after the write transaction commits (the event and job then exist, like any job in flight at the delete, see "no drain" above).
- If `RealtimeAccess.recheck` rejects after the commit, the delete still answers 200 (a warning is logged); the 5-minute sweep then removes the sockets.
