# CE-A5 prerequisite: derived actor lists for `member` attributes (reverse `reports_to` lookup)

Status: design note (issue #16), revised after the PR #26 review. Docs only. Build stays held until the human has read it.

## 1. Problem

CE-A4 gave workspaces `member` attributes (for example `reports_to`). Scopes can read the forward edge
(`actor.attributes.reports_to`: "my manager"). A manager needs the reverse edge: "rows whose SDM reports to me".
Today no scope can say it, because the actor carries only its own attributes, not the members that point at it.

## 2. Surface

Two read-only actor variables, valid only for a defined attribute of type `member`:

| Variable | Value |
|---|---|
| `actor.reports.<key>` | ids of **active** members whose `<key>` equals the actor (direct reports) |
| `actor.team.<key>` | the transitive closure, **including** the direct reports, excluding the actor |

Allowed only as the **haystack** of `in` (`{"in": [needle, {"var":"actor.reports.k"}]}`), where the needle is a `member`
attribute column or `created_by` / `updated_by` (type check on the needle column, `ATTR_FITS`-style), or `row.assignees`
(overlap semantics: true when any assignee is in the list, the same rule as `actor.attributes.<member key>` in `in`
today). Any other position fails `scope_not_compilable`. A non-user actor (system, API key) gets `[]` for both.

### 2.1 Negation is refused (blocker from review)

A list can be truncated or empty. Under negation that *widens* access: `!(row.sdm in actor.team.k)` would grant every row
when the list is empty or capped. So `actor.reports.*` / `actor.team.*` are refused **anywhere under `!` or `!=`, and in any
deny/restriction context** (a scope used as a restriction, state-lock scope, workflow denial condition): `scope_not_compilable`
("derived actor lists can only grant"). The rule is structural, not polarity-tracking: a derived-list `in` is legal only as the **root** of the scope or as a **direct
operand of `and` / `or`** (recursively, through `and` / `or` only). Everything else is refused, which covers every way to
negate or condition on it:

- under `!` (including `!!`: refused too, simpler and safe) and `!=`;
- as an operand of `==` / `!=` against a boolean (`{"==": [{"in": [...]}, false]}` is a negation in disguise);
- in the **condition** of `if` (the condition decides which branch grants, so a short list flips the result); the **branches**
  of an `if` keep the parent's rule, i.e. a derived-list `in` as a branch is legal only if the `if` itself sits where it would be;
- inside any comparison, arithmetic, `map` / `filter`, or a deny / restriction context (restriction scope, state-lock scope,
  workflow denial condition).

Refusal is `scope_not_compilable` ("derived actor lists can only grant"). With this rule truncation or an empty list can only
remove a disjunct or make a conjunct false, so it only ever narrows a grant. Negative tests: `!`, `!!`, `!=`, `== false` and
`== true` on the `in`, the `if` condition, an `if` branch (allowed when the `if` is at root / under and-or), a restriction-context
scope, and a positive control (`and` / `or` nesting, accepted).

## 3. Semantics

- **Active members only.** A suspended or removed member is not in the list, and **a suspended member in the middle of a chain
  cuts off everyone below them** for `team`. That is intended (their authority is suspended with them) and fails closed.
  The CE-A4 trigger already clears references on removal.
- **The actor is excluded from both lists even through a cycle** (A→B→A: A's team is `{B}`). Self-reference is already refused
  on write, so cycles are at least two edges long.
- **Workspace-scoped:** the query filters on the workspace id; the same user id in another workspace never matches.
- **Bounds:** depth cap 10 and 1000 ids. Truncation is deterministic (nearest first, then id), logs a `warn` (workspace id and
  key, no ids), and never errors the request. **Both limits are logged:** the depth cap is detected too (a row at depth 10 that still
  has reports is found by one extra probe on the last level, so the cut is not silent). Because lists can only grant (§2.1), truncation only narrows.

## 4. Where it is resolved

Resolved lazily, only for the keys a scope reads, **in every caller that builds a scope actor**, not only `AccessService.resolve`:

1. `scopeRefs` gains `actorReports: string[]` / `actorTeam: string[]` (prefixes `actor.reports.` / `actor.team.`).
2. One helper, `resolveDerivedLists(tx, workspaceId, userId, refs)`, returns `{ reports: Record<key,string[]>, team: Record<key,string[]> }`.
   Callers that must use it (each already calls `scopeActor` or builds a `ScopeRoot`): `AccessService.resolve` and
   `effectiveAccessFor` with its in-transaction variant (explain, "view as", notification recipients),
   `workflow-access.service.ts` (the two evaluation sites around lines 163 and 214), `forms.service.ts` and the outbox actor.
3. **An unresolved list is an error, not `[]`.** `scopeActor` takes the resolved lists; the evaluator and `bindActor` throw
   `derived_list_unresolved` when a scope reads `actor.reports.k` / `actor.team.k` and the actor has no entry for it
   (a caller that forgot to resolve fails loudly in tests instead of silently denying or, worse, granting). A non-user actor is
   resolved explicitly to `[]` by the helper.
4. The query (run in the request's own tenant transaction, i.e. as the actor's role, with `workspace_members` RLS in force; the
   system-actor and notification paths use the worker transaction of that workspace):

   ```sql
   with recursive t(id, depth, path) as (
     select m.user_id, 1, array[m.user_id] from public.workspace_members m
      where m.workspace_id = $1 and m.status = 'active' and m.attributes ->> $2 = $3
     union all
     select m.user_id, t.depth + 1, t.path || m.user_id from public.workspace_members m join t on m.attributes ->> $2 = t.id::text
      where m.workspace_id = $1 and m.status = 'active' and t.depth < 10 and not (m.user_id = any (t.path))
   ) select id from t where id <> $3::uuid group by id order by min(depth), id limit 1001
   ```
   The `path` array is a real visited set per branch (so a cycle stops at the first repeat, not at the depth cap). The direct
   case is the first select only. The 1001st row exists only to detect truncation: it is dropped and a warning logged.
5. **Cache:** the access cache is per request (`access.service.ts:160-176`). The derived lists are part of the same per-request
   entry, so an edit to `reports_to` followed by a read **in the same request** sees the old list; the next request sees the new
   one. No cross-request reuse, so nothing can go stale across actors.

Rejected: loading the lists in `tenant.guard.ts` for every request (an extra query everywhere); a SQL sub-select inside the
compiled predicate (the in-memory evaluator for single-row checks could not share it).

## 5. Validation at scope save

`validateScope` (grants, workflow-access conditions) learns the new refs: the key must be a defined `member` attribute
(`unknown_attribute` otherwise, `scope_not_compilable` for another type), and the negation rule of §2.1 applies.
`attribute-source.ts` blocks deleting the attribute **and changing its type away from `member`** while a scope reads
`actor.reports.<key>` / `actor.team.<key>` (as it does for `actor.attributes.<key>` today).

## 6. Who may set `reports_to` (CE-A5 delegation rules)

`reports_to` decides who sees whom, so writing it is delegated authority. The CE-A5 build enforces, server-side, for a caller
holding delegated `manage_members` (owners and admins are unrestricted):

1. The **target member must be in the caller's `actor.team.<key>`** before the edit (a manager cannot pull in an outsider).
2. The **new value must be the caller or in the caller's `actor.team.<key>`** (a manager cannot move a member out to a stranger).
3. **Invitations carrying `reports_to` follow the same rules** (the value is checked at create and again at accept).
4. **Self-edit stays refused** (a member cannot set their own `reports_to`), as in CE-A4.
5. Every `reports_to` change is audited (`member.attributes_changed` already carries old and new values); a refusal writes
   `member.attributes_denied`.

Tests: pulling in an outsider (403), moving a member out to a stranger (403), an invitation with an out-of-team value (403),
self-edit (refused), the allowed edits inside the team, and the audit rows.

## 7. Tests (failing first)

Direct reports; transitive team; cycle A→B→A (no self, no duplicates, stops at first repeat, not at depth 10); suspended
report excluded; suspended intermediate cuts off the chain; member with no reports (`[]`); truncation at the cap with the
nearest-first order and a warning; **negation refused** (`!`, `!!`, `!=`, `== false`, `if` condition, restriction scope; `and` / `or` nesting accepted); non-member
attribute refused; undefined key refused; attribute delete and type change blocked while referenced; same user id in another
workspace never matches; compile and evaluator agree on a row set; non-user actor gets `[]`; an unresolved list throws
`derived_list_unresolved`; the workflow-access path and the explain / view-as path resolve the lists; delegation rules of §6.

## 8. Slicing

One PR for the primitive: `scopeRefs` + `resolveDerivedLists` + all callers + compile (positive-flag) / evaluate + `validateScope`
+ attribute-source guards + docs in `access.md`. The delegation rules of §6 land with CE-A5 itself. No `packages/types` change
beyond additive optional fields on the in-memory actor, no migration, no index (workspace-scoped scan at current sizes).

## 9. Open questions (human glance), with defaults

| Question | Default |
|---|---|
| Depth 10 and 1000 ids | accept |
| A suspended member mid-chain cuts off everyone below | accept (fails closed) |
| `team` includes direct reports | yes |
| Truncation: log a warning, or refuse the request with a 4xx | log a warning (never a 4xx) |

Masking (CE-A3) does not interact with derived lists: the lists hold member ids used as needles, never column values, and masking
only changes what a viewer sees of a returned value.
