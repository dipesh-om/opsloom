import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FILE_SCHEMAS, parseYaml } from '@wb/config-format';
import type { EnvironmentFile } from '@wb/config-format';
import { CliError, clean } from './output.ts';

export interface ResolvedEnv {
  name: string;
  serverUrl: string;
  workspace: string;
  mode: 'open' | 'locked';
  values: Record<string, string>;
  secretNames: string[];
  schedules: { run: string[] };
  allowedHosts: string[] | null;
  mocks: Record<string, unknown> | null;
}

export const ENV_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/;
/** A workspace slug or uuid: one URL path segment, never `.` or `..`. */
export const WORKSPACE_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;

/** The origin of the environment's server; the key is bound to it. */
export function serverOrigin(env: ResolvedEnv): string {
  try {
    return new URL(env.serverUrl).origin;
  } catch {
    throw new CliError(1, `environment ${env.name}: server is not a URL`, 'config');
  }
}

/** Reads `environments/<name>.yaml` of the package at `dir`. Secret values never live there, only their names. */
export function resolveEnv(dir: string, name: string): ResolvedEnv {
  if (!ENV_NAME_RE.test(name)) throw new CliError(1, 'invalid environment name: letters, digits, - and _', 'usage');
  const rel = `environments/${name}.yaml`;
  let text: string;
  try {
    text = readFileSync(join(dir, rel), 'utf8');
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    throw new CliError(1, `cannot read the environment file environments/<env>.yaml in ${clean(dir)}${code ? ` (${code})` : ''}: run wb init, or pass --dir`, 'config');
  }
  const parsed = parseYaml(text, rel);
  if (parsed.issues.length > 0) throw new CliError(1, `${rel}: ${clean(parsed.issues[0]!.message)}`, 'config');
  const r = FILE_SCHEMAS.environment.safeParse(parsed.value);
  if (!r.success) throw new CliError(1, `${rel}: ${r.error.issues[0]?.path.join('.') ?? ''} ${clean(r.error.issues[0]?.message ?? 'invalid')}`.trim(), 'config');
  const e = r.data as EnvironmentFile;
  if (!WORKSPACE_RE.test(e.workspace)) throw new CliError(1, `${rel}: workspace must be a slug or id (letters, digits, - and _)`, 'config');
  return {
    name,
    serverUrl: e.server,
    workspace: e.workspace,
    mode: e.lock === 'locked' ? 'locked' : 'open',
    values: e.values ?? {},
    secretNames: e.secrets ?? [],
    schedules: { run: e.schedules ?? [] },
    allowedHosts: e.allowedHosts ?? null,
    mocks: e.mocks ? Object.fromEntries(e.mocks.map((m) => [m.operation, m.response])) : null,
  };
}
