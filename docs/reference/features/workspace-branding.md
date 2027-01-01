# Workspace branding and the branded login (CE-A2, server)

A workspace sets how its login page looks and which tiles its post-login picker shows. All of it lives in
`workspaces.settings.branding` (no new columns), written by `PATCH /v1/workspaces/:ws` (`manage_workspace`) and read back
in `WorkspaceDTO.settings.branding` by any member.

| Field | Rule |
|---|---|
| `displayName` | 1–80 characters; the login page shows it instead of the workspace name. |
| `logoUrl` | `https://` URL, no credentials, ≤ 500 characters. No file upload yet: host the image anywhere public. |
| `primaryColor` | `#rrggbb` with a contrast of at least **4.5:1 against white** (WCAG AA, white text on it). A lighter colour is **rejected** (422) so the UI never needs to guess an adjustment. `contrastOnWhite` / `isBrandColor` in `@wb/types` let the form check live. |
| `host` | Optional custom login host: a DNS name (punycode allowed), lower-cased and one trailing dot dropped on write, unique among **verified** workspaces only (a partial unique index, so an unverified claim blocks nobody and reveals nothing; the verification step must handle a clash, `host_taken`). The platform's own builder/ops/admin/API and storage hosts, their parent domain and its subdomains are refused (422). **Inert until verified**: `workspaces.branding_host_verified` (server-owned, false by default, cleared whenever the host changes) gates the host lookup. The DNS TXT proof that sets it is a follow-up, so today only `?slug=` resolves. Clients send `location.hostname`. |
| `portalTiles` | Up to 8 `{key, label, url, enabled}`; unique keys; `url` is `https://…` or a `/path` (never `javascript:`, `data:`, `http:` or `//host`). The UI renders the enabled ones as the picker (Portal / OPS / CRM …). |

`branding` is replaced as a whole on update (the rest of `settings` is still a shallow merge), so an omitted field clears.

## Public login lookup

`GET /v1/branding/login?slug=<slug>` or `?host=<host>` (exactly one; unauthenticated; a success is cacheable for 60 s, errors are not) returns
`{name, slug, logoUrl, primaryColor}` and nothing else (no id, owner, domains or tiles). Only an `active` workspace
answers; unknown, suspended and deleting all give the same `not_found`. It reads through `private.workspace_login_branding`
(SECURITY DEFINER, empty search path, `wb_app` only), so no table policy was widened. The host match is case-insensitive
and the host branch is written to be served by the partial expression index `workspaces_branding_host_key` (its predicate is in the query), the slug branch by `workspaces_slug_key`; `login_branding_plan.int-spec.ts` EXPLAINs both predicates (sequential scans discouraged, so a small table does not hide the index) and fails if either index stops being usable. Each client address (IPv6 by /64) gets 60 lookups a minute and the process 1200 (`429 rate_limited`), checked before any query.
Every branding change is audited with the branding before and after.

## Verifying the login host (DNS TXT)

A host is inert until proven. `GET /v1/workspaces/:ws/branding/host` (`manage_workspace`) returns
`{host, verified, recordName: "_wb-verify.<host>", recordValue: "wb-verify=<token>"}` (404 without a host); the token is made
on first read (under a workspace row lock, so concurrent first reads share one token; a read that finds one never writes) and
replaced when the host changes. A break-glass session is refused (`missing_permission`). Publish that TXT record, then `POST …/branding/host/verify`: a TXT query
for the name (system resolvers, 3 s, one try, first 20 records) and a constant-time compare. A miss is `422 host_unverified`
(nothing found is echoed). A match sets `branding_host_verified` in one transaction that re-checks the host (`conflict` if it
changed), audited `workspace.branding_host_verified {host}`; if another workspace already verified the same host the answer
is `409 host_taken`. 5 attempts a minute per workspace and 120 DNS queries a minute per process (`429 rate_limited`). A resolver
that fails or times out is a miss, never a 500. The platform denylist is applied again at verify time. Nothing
else sets the flag. Not built: routing/TLS/sign-in on a custom host
(infrastructure, see docs/architecture/design/ce-a2-host-verification.md).

### Re-checking verified hosts (CE-L4)

The system scheduler `wb_host_reverify` (every 10 minutes, `jobs/system-schedulers.ts`; the handler is `BrandingHostService.reverify`)
looks at up to 50 verified hosts that were last checked more than 6 hours ago (`workspaces.branding_host_checked_at`, picked by
`private.host_reverify_candidates`, served by `workspaces_host_recheck_idx`). Per host, outside any transaction, one TXT query on the
same per-process 120/min DNS bucket that `verify` uses; the result is applied in a workspace transaction that re-checks the host is
unchanged and still verified.

- record found: `branding_host_misses` goes to 0 and the check time is stamped;
- record missing (or the resolver failed): `branding_host_misses` +1; at 3 in a row (at least 12 hours) the flag is cleared and
  `workspace.branding_host_unverified {host, misses}` is audited. The token is kept, so publishing the record again and one
  `POST …/branding/host/verify` restores the host;
- a tick in which 5 or more hosts all miss is read as a resolver outage and counts no miss;
- a verified host of a `suspended` or `deleting` workspace is released (flag cleared, `workspace.branding_host_released {host, status}`)
  without a DNS query, so it does not hold the unique host for others; after reactivation the workspace verifies again with one click.

Tests: `branding_host_reverify.int-spec.ts`.

## Not built

The tile picker (L5, apps/ops). A file upload for the logo (needs the storage port; today
`logoUrl` points at a hosted image).

## The branded login page (ops)

`apps/ops` `/login` looks the workspace up server-side with `GET /v1/branding/login` and paints its name, https logo and
primary colour (`apps/ops/src/lib/login-branding.ts`, shared card `AuthCard` takes an optional `brand`). The workspace is the
first path segment of `next` (`/<slug>/...`), else the request host (only a verified custom host answers).

- **Fallback**: the page always renders. A `429 rate_limited`, a 404, any other status, a network error, a 2 s timeout or a
  malformed reply give the default "Opsloom" look; there is no retry (it would only add to the rate limit).
- The reply is not trusted to paint: a logo that is not an https URL, or a colour that fails the 4.5:1 contrast rule, is
  dropped and the default is used for that part.
- The lookup is made from the ops server, so all visitors share its client address in the per-address limit; the fallback is
  what keeps sign-in working when that budget is spent.
- Tests: `apps/ops/src/lib/login-branding.test.ts`.

## Workspace theme fields (UX-T1)

`settings.branding` also carries an optional theme, all additive; a workspace without them keeps the platform defaults.

| Field | Shape | Notes |
| --- | --- | --- |
| `textColor` | `#rrggbb` | Body text. Default `#18181b`. |
| `pageBackground` | `#rrggbb` | Page background only; cards stay white. |
| `font` | `geist` \| `dm_sans` \| `inter` | Allow-list; no runtime font fetch. |
| `gradient` | `{ from, to }` hex | Decoration only (a band or hero); text never sits on it. |

Contrast is validated by the shared `BrandingSchema`, so the server PATCH refuses a low-contrast theme (422) as well as the form:
text colour at least 4.5:1 on white and on the page background; the default text and the muted text (`#686872`) at least 4.5:1 on the page background.
Status colours, radius, spacing, the type scale and muted text are not themeable.

The ops app reads the theme from `WorkspaceDTO.settings.branding` (no new endpoint; the public login DTO is unchanged) (see "The ops theme" below).

### Settings page

Builder > Settings > Branding (`manage_workspace`) edits the colours, font and gradient with a live preview and the computed contrast ratio.
Saving replaces `settings.branding` as a whole, so the form keeps the other branding fields (display name, primary colour, login host…) and clears a field when emptied.

### The ops theme

The ops workspace layout reads `GET /v1/workspaces/:ws` (any member may) and injects one `<style>` block (`apps/ops/src/lib/workspace-theme.ts`):

- `--primary` (with white text on it, ring and sidebar accent) from `primaryColor`; `--foreground` from `textColor`; `--background` from `pageBackground`; `--brand-gradient` from `gradient`, decoration only.
- `font` swaps the shared sans family for DM Sans or Inter. Both are self-hosted (committed woff2 files declared by `@font-face` in `packages/ui/src/styles/fonts.css`; no request to a font CDN at runtime); Geist is the default.
- Light mode only (the contrast rules are checked against white cards); dark mode keeps the defaults. Cards, popovers, status colours, radius, spacing, the type scale and muted text are never themed.
- The client re-checks the stored branding with the same `BrandingSchema`; a theme that fails (or a failed fetch) is ignored whole and the app keeps its default look. Only validated `#rrggbb` values and allow-listed font keys reach the CSS.
- The branded login page is separate (`apps/ops/src/lib/login-branding.ts`) and unchanged.

