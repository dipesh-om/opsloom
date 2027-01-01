import { readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import type { SourceKind } from './sources/source.ts';

// The config file names where things are and which environment variables hold the secrets. It never holds a secret itself: a key that
// could (`apiKey`, `url` on a source) does not exist, so it is refused as unknown. Messages name keys, never values.

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export interface MigrateConfig {
  target: { url: string; apiKeyEnv: string; workspaceId: string; tables: Record<string, string> };
  sources: Record<string, { kind: SourceKind; urlEnv: string }>;
  control: { urlEnv: string };
  /** the steps module, as an absolute path */
  stepsPath: string;
  concurrency: number;
  /** the quarantine overrides file, as an absolute path */
  overridesPath: string | undefined;
  /** read from the named variables; not enumerable, so it does not appear in JSON, logs or object dumps */
  readonly secrets: { apiKey: string | undefined; controlUrl: string; sourceUrls: Record<string, string> };
}

const MAX_BYTES = 65_536;
const ENV_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
const NAME = /^[a-z][a-z0-9_]{0,39}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KINDS: readonly string[] = ['mysql', 'postgres'];
const CONCURRENCY_MAX = 16;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const keyShown = (k: string): string => (/^[A-Za-z0-9_]{1,40}$/.test(k) ? k : '?');

function only(where: string, o: Record<string, unknown>, allowed: string[]): void {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) throw new ConfigError(`${where}: unknown key "${keyShown(k)}"`);
}

function envName(where: string, v: unknown): string {
  if (typeof v !== 'string' || !ENV_NAME.test(v)) throw new ConfigError(`${where} must be the NAME of an environment variable (capital letters, digits and underscores), not the secret itself`);
  return v;
}

/** Loads and checks a config file (JSON or YAML) and reads the secrets from the environment variables it names (`secrets: 'target'`: the target's key and the control database's; `'control'`: only the control database's). */
export function loadConfig(path: string, env: Record<string, string | undefined> = process.env, opts: { secrets?: 'all' | 'target' | 'control' } = {}): MigrateConfig {
  const which = opts.secrets ?? 'all';
  if (which !== 'all' && which !== 'target' && which !== 'control') throw new ConfigError('secrets must be all, target or control');
  let text: string;
  try {
    if (statSync(path).size > MAX_BYTES) throw new ConfigError('the config file is too large');
    text = readFileSync(path, 'utf8');
  } catch (e) {
    throw e instanceof ConfigError ? e : new ConfigError('the config file cannot be read');
  }
  if (Buffer.byteLength(text) > MAX_BYTES) throw new ConfigError('the config file is too large');
  let raw: unknown;
  try {
    raw = parseYaml(text); // JSON is YAML
  } catch {
    throw new ConfigError('the config file is not valid JSON or YAML'); // the parser's text can quote the file
  }
  if (!isObject(raw)) throw new ConfigError('the config file must hold an object');
  only('config', raw, ['target', 'sources', 'control', 'steps', 'concurrency', 'overrides']);

  const t = raw.target;
  if (!isObject(t)) throw new ConfigError('target is required');
  only('target', t, ['url', 'apiKeyEnv', 'workspaceId', 'tables']);
  if (typeof t.url !== 'string' || t.url === '') throw new ConfigError('target.url must be text');
  if (/\/\/[^/?#]*@/.test(t.url)) throw new ConfigError('target.url must not carry credentials');
  if (typeof t.workspaceId !== 'string' || !UUID.test(t.workspaceId)) throw new ConfigError('target.workspaceId must be a uuid');
  const apiKeyEnv = envName('target.apiKeyEnv', t.apiKeyEnv);
  const tables: Record<string, string> = {};
  if (t.tables !== undefined) {
    if (!isObject(t.tables)) throw new ConfigError('target.tables must map table names to uuids');
    for (const [k, v] of Object.entries(t.tables)) {
      if (!NAME.test(k) || typeof v !== 'string' || !UUID.test(v)) throw new ConfigError('target.tables must map table names to uuids');
      tables[k] = v;
    }
  }

  if (!isObject(raw.sources) || Object.keys(raw.sources).length === 0) throw new ConfigError('sources must name at least one source');
  const sources: MigrateConfig['sources'] = {};
  for (const [name, s] of Object.entries(raw.sources)) {
    if (!NAME.test(name)) throw new ConfigError('a source name is lower-case letters, digits and underscores');
    if (!isObject(s)) throw new ConfigError(`sources.${name} must be an object`);
    only(`sources.${name}`, s, ['kind', 'urlEnv']);
    if (typeof s.kind !== 'string' || !KINDS.includes(s.kind)) throw new ConfigError(`sources.${name}.kind must be mysql or postgres`);
    sources[name] = { kind: s.kind as SourceKind, urlEnv: envName(`sources.${name}.urlEnv`, s.urlEnv) };
  }

  if (!isObject(raw.control)) throw new ConfigError('control is required: { urlEnv }');
  only('control', raw.control, ['urlEnv']);
  const controlEnv = envName('control.urlEnv', raw.control.urlEnv);

  if (typeof raw.steps !== 'string' || raw.steps === '') throw new ConfigError('steps must be the path of the steps module');
  if (typeof raw.concurrency !== 'number' || !Number.isSafeInteger(raw.concurrency) || raw.concurrency < 1 || raw.concurrency > CONCURRENCY_MAX) {
    throw new ConfigError(`concurrency must be a whole number of 1..${CONCURRENCY_MAX}`);
  }
  if (raw.overrides !== undefined && (typeof raw.overrides !== 'string' || raw.overrides === '')) throw new ConfigError('overrides must be a file path');

  const need = (name: string): string => {
    const v = env[name];
    if (typeof v !== 'string' || v === '') throw new ConfigError(`the environment variable ${name} is not set`);
    return v;
  };
  // `status`, `recon` and `summary` only read the control database, so they ask for nothing else
  const sourceUrls: Record<string, string> = {};
  if (which === 'all') for (const [name, s] of Object.entries(sources)) sourceUrls[name] = need(s.urlEnv);
  const secrets = { apiKey: which === 'control' ? undefined : need(apiKeyEnv), controlUrl: need(controlEnv), sourceUrls };

  const base = dirname(resolve(path));
  const config = {
    target: { url: t.url, apiKeyEnv, workspaceId: t.workspaceId, tables },
    sources,
    control: { urlEnv: controlEnv },
    stepsPath: resolve(base, raw.steps),
    concurrency: raw.concurrency,
    overridesPath: raw.overrides === undefined ? undefined : resolve(base, raw.overrides as string),
  } as MigrateConfig;
  Object.defineProperty(config, 'secrets', { value: secrets, enumerable: false });
  return config;
}
