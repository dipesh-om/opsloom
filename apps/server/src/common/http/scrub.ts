// Secret scrubbing for connector calls (spec §2.14.2 step 12). Ported from v2
// main:packages/core/src/server/integrations/execute.ts (secretNeedles/scrubSecret/capOutput); secretNeedles no
// longer needs the connector — the basic-auth username is passed explicitly.

export interface SecretNeedleOptions {
  /** Set for basic-auth connectors: adds the base64 `username:secret` credentials as a needle. */
  basicUsername?: string;
}

/**
 * The strings a connector secret can appear as in a response or an error: the secret itself, its URL-encoded forms
 * (encodeURIComponent, and the form encoding URLSearchParams gives an api_key_query secret in the request URL:
 * space as "+", !'()~ escaped — what an upstream echoes back in a redirect Location or an error) and (basic auth)
 * the base64 credentials. Longest first, so a needle inside a longer one can't leave part of the longer one behind.
 * Secrets shorter than 4 characters aren't scrubbed (they would mangle every response).
 */
export function secretNeedles(secret: string | null, opts: SecretNeedleOptions = {}): string[] {
  if (!secret || secret.length < 4) return [];
  const out = new Set([secret, encodeURIComponent(secret), new URLSearchParams({ s: secret }).toString().slice(2)]);
  if (opts.basicUsername !== undefined) out.add(Buffer.from(`${opts.basicUsername}:${secret}`).toString('base64'));
  return [...out].sort((a, b) => b.length - a.length);
}

/** Replaces every occurrence of the needles in strings (values and keys, recursively) with •••. */
export function scrubSecret<T>(value: T, needles: string[]): T {
  if (needles.length === 0) return value;
  const fix = (s: string) => needles.reduce((acc, n) => acc.split(n).join('•••'), s);
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return fix(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v !== null && typeof v === 'object') {
      return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [fix(k), walk(x)]));
    }
    return v;
  };
  return walk(value) as T;
}

/**
 * Caps a JSON value for logging: above `maxBytes` (UTF-8 bytes of its JSON text) it is replaced by
 * `{truncated: true, bytes}`. Track O logs output capped at 64 KB. `undefined` is logged as `null`.
 */
export function capJson(value: unknown, maxBytes: number): unknown {
  const text = JSON.stringify(value ?? null);
  const bytes = Buffer.byteLength(text, 'utf8');
  return bytes > maxBytes ? { truncated: true, bytes } : (value ?? null);
}
