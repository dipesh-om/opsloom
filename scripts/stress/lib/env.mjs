// Stress runner environment: the local-only target guard, load profiles and import tiers.
//
// Every S script refuses to run unless PLATFORM_URL and DB_URL point at 127.0.0.1 or localhost, and on
// none of the shared-stack ports 5432, 6543, 8000, 3001-3004 (track S § Global Constraints). A missing, unparseable or port-less URL (the default port is a shared one) is refused the same way:
// nothing ever falls back to a default host.

/** @typedef {'smoke'|'nominal'|'load'|'stress'|'breakpoint'|'soak'} LoadProfile */
/** @typedef {'100k'|'200k'|'500k'|'1m'} ImportTier */
/**
 * @typedef {object} ImportTierInfo
 * @property {ImportTier} tier
 * @property {number} trips     Uber trips (CSV and REST)
 * @property {number} quality   Uber quality rows
 * @property {number} deadKm    GPS dead km rows
 * @property {number} challans  challan rows
 * @property {number} chunks    CSV chunks of 5k rows
 */

/** @type {LoadProfile[]} */
export const LOAD_PROFILES = ['smoke', 'nominal', 'load', 'stress', 'breakpoint', 'soak'];

/** Import tiers table (track S § Global Constraints). @type {Record<ImportTier, ImportTierInfo>} */
export const IMPORT_TIERS = {
  '100k': { tier: '100k', trips: 100_000, quality: 10_000, deadKm: 20_000, challans: 4_000, chunks: 20 },
  '200k': { tier: '200k', trips: 200_000, quality: 20_000, deadKm: 40_000, challans: 8_000, chunks: 40 },
  '500k': { tier: '500k', trips: 500_000, quality: 50_000, deadKm: 100_000, challans: 20_000, chunks: 100 },
  '1m': { tier: '1m', trips: 1_000_000, quality: 100_000, deadKm: 200_000, challans: 40_000, chunks: 200 },
};

/** Default tier per profile; `1m` is never a default (manual `--rows 1m` only). @type {Record<LoadProfile, ImportTier>} */
const DEFAULT_TIER = {
  smoke: '100k',
  nominal: '100k',
  load: '200k',
  stress: '500k',
  breakpoint: '500k',
  soak: '500k',
};

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost']);
// libpq / pg-connection-string let the query string override the host.
const HOST_OVERRIDES = ['host', 'hostaddr', 'port'];
// The only query parameters a target URL may carry; anything else could redirect the connection.
const QUERY_ALLOWLIST = new Set(['sslmode']);
// DB_URL must be a TCP postgres URL: pg-connection-string turns `socket://<any host>/<path>` into a Unix
// socket at <path>, ignoring the host. Every other target is an HTTP endpoint.
const DB_PROTOCOLS = ['postgres:', 'postgresql:'];
const HTTP_PROTOCOLS = ['http:', 'https:'];
// Ports of the shared dev stack and the live databases: a stress run never targets them (hard rule of the track).
const SHARED_PORTS = new Set(['5432', '6543', '8000', '3001', '3002', '3003', '3004']);

/**
 * Throws unless `value` is a URL whose host is exactly 127.0.0.1 or localhost.
 * @param {string} name   variable name, used in the message; `DB_URL` needs postgres://, others http(s)://
 * @param {string | undefined} value
 */
export function assertLocalUrl(name, value) {
  const fail = () => {
    throw new Error(`stress: ${name} must point at 127.0.0.1 or localhost`);
  };
  if (!value) fail();
  let url;
  try {
    url = new URL(value);
  } catch {
    fail();
  }
  if (!(name === 'DB_URL' ? DB_PROTOCOLS : HTTP_PROTOCOLS).includes(url.protocol)) fail();
  if (!LOCAL_HOSTS.has(url.hostname)) fail();
  // No port means the protocol default (pg: 5432), which is a shared port: require an explicit one.
  if (!url.port) fail();
  if (SHARED_PORTS.has(url.port)) throw new Error(`stress: ${name} uses port ${url.port}, which belongs to a shared stack; refusing`);
  for (const k of url.searchParams.keys()) {
    if (HOST_OVERRIDES.includes(k.toLowerCase()) || !QUERY_ALLOWLIST.has(k)) fail();
  }
}

/**
 * The target guard: PLATFORM_URL, DB_URL, checked in that order.
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} env
 */
export function assertLocalTargets(env) {
  for (const name of ['PLATFORM_URL', 'DB_URL']) assertLocalUrl(name, env[name]);
}

/**
 * The import tier for a run: an explicit `rows` wins, otherwise the profile's default.
 * @param {LoadProfile} profile
 * @param {ImportTier} [rows]
 * @returns {ImportTierInfo}
 */
export function importTier(profile, rows) {
  if (!LOAD_PROFILES.includes(profile)) throw new Error(`stress: unknown profile "${profile}" (known: ${LOAD_PROFILES.join(', ')})`);
  const tier = rows ?? DEFAULT_TIER[profile];
  if (!Object.hasOwn(IMPORT_TIERS, tier)) {
    throw new Error(`stress: unknown rows tier "${tier}" (known: ${Object.keys(IMPORT_TIERS).join(', ')})`);
  }
  return { ...IMPORT_TIERS[tier] };
}
