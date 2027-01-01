// Better Auth sign-in for scripts (spec 9.10): POST /v1/auth/sign-in/email, keep the session cookie, GET /v1/auth/token.
// Replaces the GoTrue password grant. Never echoes the password. `origin` must be a trusted origin of the API (BUILDER_URL).

/**
 * @param {string} baseUrl the API origin (PLATFORM_URL), no trailing slash needed
 * @param {string} email
 * @param {string} password
 * @param {{origin?: string; fetch?: typeof fetch; sleep?: (ms: number) => Promise<void>}} [opts]
 * @returns {Promise<string>} the access token (ES256 JWT, 15 minutes)
 */
export async function signInForToken(baseUrl, email, password, { origin, fetch: f = globalThis.fetch, sleep = (ms) => new Promise((res) => setTimeout(res, ms)) } = {}) {
  if (!origin) throw new Error('signInForToken needs the origin (BUILDER_URL of the stack you own): there is no default, the ports 3001-3005 belong to someone else');
  const base = baseUrl.replace(/\/+$/, '');
  let last = '';
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await f(`${base}/v1/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ email, password }),
    });
    if (r.ok) {
      const cookie = (r.headers?.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
      const t = await f(`${base}/v1/auth/token`, { headers: { cookie } });
      const body = await t.json().catch(() => ({}));
      if (t.ok && typeof body.token === 'string') return body.token;
      last = `token ${t.status}`;
    } else {
      last = String(r.status);
    }
    if (!/^(429|5\d\d)$/.test(last) && !last.startsWith('token 5')) break;
    // the sign-in limiter is 10/min per address: on 429 wait out the window (Retry-After, else 61s), not a short backoff
    const ra = Number(r.headers?.get?.('x-retry-after') ?? r.headers?.get?.('retry-after'));
    await sleep(last === '429' ? Math.min(Number.isFinite(ra) && ra > 0 ? ra * 1000 : 61_000, 65_000) : 500 * (attempt + 1));
  }
  throw new Error(`sign-in as ${email} failed: ${last}`);
}
