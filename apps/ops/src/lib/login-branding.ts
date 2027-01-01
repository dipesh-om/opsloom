import { isBrandColor, isSafeLink, LoginBrandingDTOSchema, type LoginBrandingDTO } from "@wb/types";

/** What the login page paints for a workspace; `null` fields mean "keep the default look". */
export type LoginBrand = { name: string; logoUrl: string | null; primaryColor: string | null };

export type LoginBrandingQuery = { slug: string } | { host: string };

const SLUG = /^[a-z0-9-]{1,48}$/;
const LOOKUP_TIMEOUT_MS = 2000;

/** The workspace a sign-in is for: the first path segment of `next` (`/<slug>/t/...`), else none. */
export function slugOfNext(next: string | null | undefined): string | null {
  const seg = next?.match(/^\/([a-z0-9-]{1,48})(?:[/?#]|$)/)?.[1];
  return seg && SLUG.test(seg) ? seg : null;
}

/** Slug first (it works today), else the request host (only a verified custom host answers). */
export function brandingQueryOf(next: string | null | undefined, host: string | null | undefined): LoginBrandingQuery | null {
  const slug = slugOfNext(next);
  if (slug) return { slug };
  const h = host?.split(":")[0]?.trim();
  return h ? { host: h } : null;
}

/** Never trust the reply to paint: only an https logo and a colour that passes the contrast rule are used. */
function safeBrand(dto: LoginBrandingDTO): LoginBrand {
  return {
    name: dto.name,
    logoUrl: dto.logoUrl && isSafeLink(dto.logoUrl, { httpsOnly: true }) ? dto.logoUrl : null,
    primaryColor: dto.primaryColor && isBrandColor(dto.primaryColor) ? dto.primaryColor : null,
  };
}

/**
 * `GET /v1/branding/login` for the login page. The page must always render, so this never throws: a 429 (the lookup is
 * rate limited per client address), 404, any other status, a network error, a timeout or a malformed reply all give `null`
 * and the page keeps its default branding. Errors are not retried (a retry would only add to the rate limit).
 */
export async function loadLoginBranding(
  query: LoginBrandingQuery | null,
  opts: { baseUrl: string; fetch?: typeof fetch; timeoutMs?: number },
): Promise<LoginBrand | null> {
  if (!query) return null;
  try {
    const url = new URL("/v1/branding/login", opts.baseUrl);
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
    const res = await (opts.fetch ?? fetch)(url, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(opts.timeoutMs ?? LOOKUP_TIMEOUT_MS),
      cache: "no-store",
    });
    if (!res.ok) return null;
    const parsed = LoginBrandingDTOSchema.safeParse(await res.json());
    return parsed.success ? safeBrand(parsed.data) : null;
  } catch {
    return null;
  }
}
