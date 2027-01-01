import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Exec, Io } from './io.ts';
import { CliError } from './output.ts';

/** `wb_<live|test>_<10 chars>_<52 chars>`, the shape the server issues. */
export const KEY_RE = /^wb_(live|test)_[a-z2-7]{10}_[a-z2-7]{52}$/;

const SERVICE = 'wb-cli';
/** Lower case, digits and `_` only, so two names can never map to the same variable (`dev-x`, `Dev_X` and `dev_x` would). */
const CRED_ENV_RE = /^[a-z][a-z0-9_]{0,63}$/;

function credEnv(env: string): string {
  if (!CRED_ENV_RE.test(env)) throw new CliError(1, 'for credentials an environment name is lower case letters, digits and _ (for example dev, qa, prod_eu)', 'usage');
  return env;
}

export const keyVar = (env: string): string => `WB_API_KEY_${credEnv(env).toUpperCase()}`;
export const serverVar = (env: string): string => `WB_SERVER_${credEnv(env).toUpperCase()}`;

const credDir = (io: Io): string => join(io.home, '.config', 'wb');
const credFile = (io: Io): string => join(credDir(io), 'credentials.json');

export const defaultExec: Exec = (cmd, args, input) => {
  try {
    const r = spawnSync(cmd, args, { input, encoding: 'utf8', timeout: 10_000, stdio: ['pipe', 'pipe', 'ignore'] });
    return { ok: r.status === 0 && !r.error, out: r.stdout ?? '' };
  } catch {
    return { ok: false, out: '' };
  }
};

interface Entry { key: string; origin: string }
/** The keychain value: base64url of the JSON, so it holds no quote or space whatever the origin contains. */
const encode = (e: Entry): string => Buffer.from(JSON.stringify(e)).toString('base64url');
const parseEntry = (v: unknown): Entry | null => {
  let o: unknown = v;
  if (typeof v === 'string') {
    const decoded = /^[A-Za-z0-9_-]+$/.test(v) ? Buffer.from(v, 'base64url').toString('utf8') : v;
    o = safeJson(decoded) ?? safeJson(v);
  }
  if (o && typeof o === 'object' && typeof (o as Entry).key === 'string' && typeof (o as Entry).origin === 'string' && (o as Entry).key) return { key: (o as Entry).key, origin: (o as Entry).origin };
  return null;
};
const safeJson = (s: string): unknown => {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
};

function readFile(io: Io): Record<string, unknown> {
  const v = safeJson((() => {
    try {
      return readFileSync(credFile(io), 'utf8');
    } catch {
      return '';
    }
  })());
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function writeFileAtomic(io: Io, data: Record<string, unknown>): void {
  mkdirSync(credDir(io), { recursive: true, mode: 0o700 });
  chmodSync(credDir(io), 0o700);
  const tmp = `${credFile(io)}.${randomBytes(8).toString('hex')}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  chmodSync(tmp, 0o600);
  renameSync(tmp, credFile(io));
}

const useKeychain = (io: Io): 'darwin' | 'linux' | null => (io.keychain && (io.platform === 'darwin' || io.platform === 'linux') ? io.platform : null);

export interface Loaded { key: string; warning?: string }

/**
 * The key of an environment, bound to the server origin it was stored for: `WB_API_KEY_<ENV>` (CI), else the OS keychain, else the
 * credentials file. `WB_SERVER_<ENV>` pins the origin the key may be sent to. Never an argument.
 */
export function loadKey(io: Io, env: string, origin: string): Loaded {
  const pin = io.env[serverVar(env)];
  // A key in the environment goes only where the pin says: otherwise a changed `environments/<env>.yaml` could send a CI key anywhere.
  if (io.env[keyVar(env)] && !pin) throw new CliError(1, `${keyVar(env)} is set but ${serverVar(env)} is not: set ${serverVar(env)} to the environment's server (${origin}) so the key is only sent there`, 'credentials');
  if (pin) {
    let pinned: string;
    try {
      pinned = new URL(pin).origin;
    } catch {
      throw new CliError(1, `${serverVar(env)} is not a URL`, 'config');
    }
    if (pinned !== origin) throw new CliError(1, `the environment's server (${origin}) is not the pinned one (${pinned}, ${serverVar(env)}): the key is not sent`, 'credentials');
  }
  const fromEnv = io.env[keyVar(env)];
  if (fromEnv) return { key: fromEnv.trim() };

  const exec = io.exec ?? defaultExec;
  const kc = useKeychain(io);
  let stored: Entry | null = null;
  let source = 'the credentials file';
  if (kc) {
    const r = kc === 'darwin' ? exec('security', ['find-generic-password', '-s', SERVICE, '-a', env, '-w']) : exec('secret-tool', ['lookup', 'service', SERVICE, 'env', env]);
    if (r.ok) {
      stored = parseEntry(r.out.trim());
      source = 'the OS keychain';
    }
  }
  let warning: string | undefined;
  if (!stored) {
    stored = parseEntry(readFile(io)[env]);
    if (stored && kc) warning = `using the key in ${credFile(io)}: the OS keychain had no usable entry (or is unavailable); run wb login --env ${env} again to move it`;
  }
  if (!stored) throw new CliError(1, `no API key for environment "${env}": run \`wb login --env ${env}\` or set ${keyVar(env)}`, 'credentials');
  if (stored.origin !== origin) {
    throw new CliError(1, `the key in ${source} was stored for ${stored.origin}, but the environment's server is ${origin}: the key is not sent; run wb login --env ${env} again`, 'credentials');
  }
  return { key: stored.key, warning };
}

export interface Saved {
  store: 'keychain' | 'secret-tool' | 'file';
  /** Set when the key went to the plain file store. */
  warning?: string;
}

/** Stores a key and the origin it is for: the OS keychain when there is one, else `~/.config/wb/credentials.json` (0600) with a warning. */
export function saveKey(io: Io, env: string, key: string, origin: string): Saved {
  credEnv(env);
  if (!KEY_RE.test(key)) throw new CliError(1, 'that is not an API key (expected wb_live_... or wb_test_...)', 'usage');
  const exec = io.exec ?? defaultExec;
  const kc = useKeychain(io);
  const value = encode({ key, origin });
  const read = (): { ok: boolean; out: string } => (kc === 'darwin' ? exec('security', ['find-generic-password', '-s', SERVICE, '-a', env, '-w']) : exec('secret-tool', ['lookup', 'service', SERVICE, 'env', env]));
  if (kc) {
    // `security -i` reads the command from stdin, so the value is never in a process argument list; it may exit 0 when the inner command
    // fails, so nothing counts as saved until the value reads back identically.
    const w = kc === 'darwin' ? exec('security', ['-i'], `add-generic-password -U -s ${SERVICE} -a "${env}" -w ${value}\n`) : exec('secret-tool', ['store', '--label', `wb ${env}`, 'service', SERVICE, 'env', env], value);
    const back = w.ok ? read() : null;
    if (back?.ok && back.out.trim() === value) return dropFileEntry(io, env, { store: kc === 'darwin' ? 'keychain' : 'secret-tool' });
    writeFileAtomic(io, { ...readFile(io), [env]: { key, origin } });
    return { store: 'file', warning: `the OS keychain did not store the key (not verified on read-back): it is in ${credFile(io)} (mode 0600); prefer ${keyVar(env)} in CI` };
  }
  writeFileAtomic(io, { ...readFile(io), [env]: { key, origin } });
  return { store: 'file', warning: `no OS keychain available: the key is stored in ${credFile(io)} (mode 0600); prefer ${keyVar(env)} in CI` };
}

/** After a keychain save, a stale file entry must not outlive it. */
function dropFileEntry(io: Io, env: string, saved: Saved): Saved {
  const f = readFile(io);
  if (env in f) {
    delete f[env];
    writeFileAtomic(io, f);
  }
  return saved;
}
