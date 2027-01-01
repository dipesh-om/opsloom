import { KitHttpError } from './client.ts';
import { assertTestHost } from './guard.ts';

const REFRESH_MARGIN_MS = 60_000;

export interface SignInOptions {
  baseUrl: string;
  origin: string;
  email: string;
  password: string;
  allowedHosts?: readonly string[];
  fetch?: typeof fetch;
  /** Injected in tests. */
  sleep?: (ms: number) => Promise<void>;
}

/** Better Auth email sign-in. The session cookie is kept; `token()` gives the 15-minute access token, cached until a minute before it expires. */
export async function signInApi(o: SignInOptions): Promise<{ cookie: string; token: () => Promise<string> }> {
  assertTestHost(o.baseUrl, { allowedHosts: o.allowedHosts ?? [] }); // the password goes to this host
  const base = o.baseUrl.replace(/\/+$/, '');
  const doFetch = o.fetch ?? ((input, init) => fetch(input, init));
  const sleep = o.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  // A refused sign-in names status, step and the email (safe to name), never the password or a response body.
  const refused = (status: number, step: string): KitHttpError => {
    const e = new KitHttpError({ status, code: step, path: '/v1/auth' });
    e.message = `${e.message} email=${o.email.replace(/[^\w.@+-]/g, '?').slice(0, 120)}`;
    return e;
  };

  const signIn = async (): Promise<Response> => {
    try {
      return await doFetch(`${base}/v1/auth/sign-in/email`, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/json', origin: o.origin },
        body: JSON.stringify({ email: o.email, password: o.password }),
      });
    } catch {
      throw refused(0, 'network');
    }
  };
  let res = await signIn();
  if (res.status === 429) {
    // the sign-in limiter is per address: wait out the window once
    const ra = Number(res.headers.get('x-retry-after') ?? res.headers.get('retry-after'));
    await sleep(Math.min(Number.isFinite(ra) && ra > 0 ? ra * 1000 : 61_000, 65_000));
    res = await signIn();
  }
  if (!res.ok) throw refused(res.status, 'sign_in');
  const cookie = (res.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');

  let cached: { token: string; expiresAt: number } | null = null;
  let pending: Promise<string> | null = null;
  async function fetchToken(): Promise<string> {
    let tr: Response;
    try {
      tr = await doFetch(`${base}/v1/auth/token`, { redirect: 'manual', headers: { cookie } });
    } catch {
      throw refused(0, 'network');
    }
    const body = (await tr.json().catch(() => ({}))) as { token?: unknown };
    if (!tr.ok || typeof body.token !== 'string') throw refused(tr.status, 'token');
    let exp: number | undefined;
    try {
      exp = (JSON.parse(Buffer.from(body.token.split('.')[1] ?? '', 'base64url').toString() || '{}') as { exp?: number }).exp;
    } catch {
      exp = undefined;
    }
    cached = { token: body.token, expiresAt: typeof exp === 'number' && Number.isFinite(exp) ? exp * 1000 : Date.now() + 900_000 };
    return body.token;
  }
  const token = async (): Promise<string> => {
    if (cached && cached.expiresAt - REFRESH_MARGIN_MS > Date.now()) return cached.token;
    pending ??= fetchToken().finally(() => {
      pending = null;
    });
    return pending;
  };
  await token(); // sign in eagerly so bad setup fails fast
  return { cookie, token };
}
