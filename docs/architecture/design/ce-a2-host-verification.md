# CE-A2 follow-up: custom login host verification (design note)

Status: proposal for the coordinator's review and the human glance. No code in this PR.

## Why

`settings.branding.host` is inert until `workspaces.branding_host_verified` is true (PR #34). Nothing sets that flag yet, so
only `?slug=` resolves. This note defines how a workspace manager proves control of a host, and what sets the flag.

## Proof: a DNS TXT record

1. The manager sets `branding.host` (PATCH, as today). The server creates a **challenge** for that host.
2. `GET /v1/workspaces/:ws/branding/host` (`manage_workspace`) returns
   `{host, verified, recordName: "_wb-verify.<host>", recordValue: "wb-verify=<token>"}`; 404 if no host is set.
3. The manager publishes the TXT record, then calls `POST /v1/workspaces/:ws/branding/host/verify` (`manage_workspace`, 200).
4. The server resolves `TXT _wb-verify.<host>`; the host is verified when **any** returned string equals `recordValue`
   (constant-time compare). A miss answers `422 host_unverified` with `{recordName}` and no detail about what was found
   (the resolver result is not echoed).

Token: 32 random bytes, base64url, stored in `public.workspace_host_challenges (workspace_id pk, host, token, created_at)`
(RLS like `workspaces`: tenant wall, `wb_app`). It is a proof-of-control value, not a credential: it is shown to the manager
and published in DNS, so it is stored in clear. A new host (or `null`) replaces the row in the same transaction as the PATCH,
which also clears `branding_host_verified` (already true in #34).

## What sets the flag

Only the verify route, in one transaction: lock the workspace row, re-check that the stored `branding.host` still equals the
challenge's host (a host changed meanwhile fails with `conflict`), set `branding_host_verified = true`, audit
`workspace.branding_host_verified {host}`. The partial unique index `workspaces_branding_host_key` decides a race between two
workspaces: the loser gets `409 host_taken` and stays unverified. No API writes the flag directly; `UpdateWorkspaceRequest`
cannot carry it.

## Safety

- **No fetches.** One DNS TXT query through `dns.promises.Resolver` (system resolvers, 3 s timeout, 1 try). The queried name
  is only `_wb-verify.` + a host that passed `BrandingSchema` and the platform denylist, so a caller cannot aim the server at
  an internal name, an IP literal or a path. Answers are capped (first 20 records, 512 bytes each).
- **Rate limit.** 5 verify calls a minute per workspace (`RateLimitService.take`), so the route is not a DNS amplifier.
- **Denylist re-applied** at verify time (the platform URLs may change after the host was set).
- **Re-verification.** Domains lapse and change hands. A daily job re-resolves each verified host; after 3 consecutive misses
  it clears the flag and audits `workspace.branding_host_unverified` (a single transient resolver failure must not cut a
  workspace off its login page). Decision for the human: ship the job with the route, or as a second PR (recommended: second
  PR; the route alone is already safe because unverified is the default and a lapsed domain only affects branding of a login page).
- **Platform override.** A platform admin can set or clear the flag for support through the platform surface (audited, not in
  this note's route set). Optional; decide with the human.

## Out of scope (infrastructure, open)

Serving the login page on the custom host needs routing and TLS for that hostname, and Better Auth `trustedOrigins`/cookie
domain for it (`identity.config.ts` lists only BUILDER/OPS/ADMIN today). This note only makes the *branding lookup by host*
safe; whether and how a custom host can actually sign users in is a separate infrastructure decision and should not be
promised in the UI until it exists.

## Tests (failing first)

- challenge is created on host set and replaced on host change/clear; GET returns the record; 404 without a host;
- verify with a fake resolver: match verifies and flips the lookup; miss gives `host_unverified` without echoing records;
  a record for another workspace's token fails; a case/trailing-dot variant of the host still matches;
- host changed between challenge and verify: `conflict`; two workspaces racing: one `host_taken`;
- non-manager 403; non-member 404; rate limit 429 on the sixth call;
- denylist re-applied at verify; resolver timeout/NXDOMAIN are `host_unverified`, never 500;
- audit rows carry the host and no token.

## Docs / contract

`docs/reference/features/workspace-branding.md` gains the flow; `packages/types` gains `HostChallengeDTOSchema` and the
`host_unverified` error code (additive, same PR as the routes). Baseline: one new table, edited directly, regenerated with
`db-baseline.mjs` (no migration files).
