# Response security headers

Every app and the API set their own security headers, so they hold whatever sits in front. HSTS is not set by the apps: the front proxy owns it, and local `http://localhost` development never receives it.

| Header | builder, ops | admin | server API |
| --- | --- | --- | --- |
| `X-Frame-Options` | `DENY` | `DENY` | `DENY` |
| `Content-Security-Policy: frame-ancestors 'none'` | always enforced | part of the enforced policy | always enforced |
| `X-Content-Type-Options` | `nosniff` | `nosniff` | `nosniff` |
| `Referrer-Policy` | `strict-origin-when-cross-origin` (`no-referrer` on `/auth/update-password` and, in ops, `/invite/*`) | `no-referrer` | `strict-origin-when-cross-origin` |
| `Permissions-Policy` | `camera` and `geolocation` for `self` (the photo and GPS fields live here), everything else off | all off | all off |
| Full `Content-Security-Policy` | **Report-Only** until enforced | enforced since Task 16 | **Report-Only** (`default-src 'none'`) until enforced |

`frame-ancestors` is ignored inside a Report-Only policy, so it is also sent as its own enforced policy.

## Switching the content policy to enforce

One flag: `CSP_ENFORCE=true` (default `false`, constant `CSP_ENFORCE_DEFAULT`). The Next apps read it at **build** time (Next resolves `headers()` into the routes manifest), so set it where the apps are built; the API reads it at start. Do the switch after a clean week of Report-Only reports. There is no report endpoint yet: until one exists, watch the browser console on the live pages for `Content-Security-Policy-Report-Only` violations, and add a `report-uri` before relying on field reports.

## Version headers

The three Next.js apps set `poweredByHeader: false`, so `X-Powered-By: Next.js` is gone. For nginx, include `ops/nginx/hide-versions.conf` (`server_tokens off;`) in the VM config: the `Server` header then says `nginx` without a version or operating system (the header itself stays). `scripts/hide-versions.test.mjs` checks the snippet and the three configs. The live VM config changes only when the next release is rolled out.

## Known limits

- `script-src 'unsafe-inline'` stays (Next's inline bootstrap scripts); a per-request nonce in `proxy.ts` is the follow-up. `unsafe-eval` is dev-only.
- `connect-src` is `'self'` plus the platform origin (and its `ws`/`wss` form for realtime), from `NEXT_PUBLIC_PLATFORM_URL`.
- `img-src` allows `https:` for logos and avatars; tighten it once the image hosts are fixed.

Code: `packages/core/src/security-headers.ts` (builder, ops), `apps/admin/src/lib/security-headers.ts`, `apps/server/src/common/security-headers.ts`. Tests: the same names with `.test.ts`, plus `security-headers.config.test.ts` in each app and `apps/server/src/setup.spec.ts`.
