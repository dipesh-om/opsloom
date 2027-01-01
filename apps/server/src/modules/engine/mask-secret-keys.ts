export const MASK = '•••';
const MAX_DEPTH = 16;
// compared on the key with everything but letters and digits removed and lower-cased (`apiKey`, `api_key`, `Api-Key` alike)
const SECRET_PARTS = ['password', 'passwd', 'secret', 'token', 'apikey', 'authorization', 'credential', 'signature', 'privatekey', 'bearer', 'cookie'];
const SECRET_WORDS = new Set(['auth', 'otp', 'pin', 'pwd']);

/** True for a key that looks like it holds a secret (by its words, not by a substring: `author` and `bypass` are not). */
export const isSecretKey = (k: string): boolean => {
  const n = k.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (SECRET_PARTS.some((x) => n.includes(x))) return true;
  return k.split(/[^A-Za-z0-9]+|(?<=[a-z])(?=[A-Z])/).some((w) => SECRET_WORDS.has(w.toLowerCase()));
};

/** Masks the value of every key that looks like a secret (any depth); the rest is returned as it is. */
export function maskSecretKeys<T>(value: T, depth = 0): T {
  if (value === null || typeof value !== 'object') return value;
  if (depth >= MAX_DEPTH) return MASK as unknown as T;
  if (Array.isArray(value)) return value.map((x) => maskSecretKeys(x, depth + 1)) as unknown as T;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, isSecretKey(k) ? MASK : maskSecretKeys(v, depth + 1)])) as T;
}

/** Dotted paths of the values that are exactly `•••` (what `maskSecretKeys` left behind). */
export function maskedPaths(value: unknown, prefix = '', depth = 0): string[] {
  if (value === MASK) return prefix === '' ? [] : [prefix];
  if (value === null || typeof value !== 'object' || depth >= MAX_DEPTH) return [];
  const entries: [string, unknown][] = Array.isArray(value) ? value.map((v, i) => [String(i), v]) : Object.entries(value as Record<string, unknown>);
  return entries.flatMap(([k, v]) => maskedPaths(v, prefix === '' ? k : `${prefix}.${k}`, depth + 1));
}
