import { readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { parse } from 'yaml';

export interface KitSettings {
  env: string;
  pkgDir: string;
  serverUrl: string;
  opsUrl: string;
  allowedHosts: string[];
  runnerEmail: string;
  outDir: string;
}

type Env = Record<string, string | undefined>;

function need(env: Env, name: string): string {
  const v = env[name];
  if (!v) throw new Error(`${name} is required`);
  return v;
}

function noUserinfo(url: string, label: string): void {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error(`${label} is not a valid URL`);
  }
  if (u.username || u.password) throw new Error(`${label} must not contain credentials`);
}

/** Where the kit writes run.json, auth state, screens and reports. */
export function outDirOf(env: Env = process.env): string {
  return env.WB_TEST_OUT_DIR || join(process.cwd(), '.test-results', 'kit');
}

export function readKitSettings(env: Env = process.env): KitSettings {
  const name = (env.WB_TEST_ENV || 'dev').toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(name)) throw new Error('WB_TEST_ENV is not a valid environment name');
  const pkgDir = need(env, 'WB_TEST_PKG_DIR');
  if (!isAbsolute(pkgDir)) throw new Error('WB_TEST_PKG_DIR must be an absolute path');
  const opsUrl = need(env, 'WB_TEST_OPS_URL');
  const runnerEmail = need(env, 'WB_TEST_RUNNER_EMAIL');

  let serverUrl = env[`WB_SERVER_${name.toUpperCase().replace(/-/g, '_')}`];
  if (!serverUrl) {
    let doc: { server?: unknown } | null;
    try {
      doc = parse(readFileSync(join(pkgDir, 'environments', `${name}.yaml`), 'utf8')) as { server?: unknown } | null;
    } catch {
      throw new Error(`environments/${name}.yaml could not be read`);
    }
    if (typeof doc?.server !== 'string' || !doc.server) throw new Error(`environments/${name}.yaml has no server`);
    serverUrl = doc.server;
  }
  noUserinfo(serverUrl, 'server url');
  noUserinfo(opsUrl, 'WB_TEST_OPS_URL');
  return {
    env: name,
    pkgDir,
    serverUrl,
    opsUrl,
    allowedHosts: (env.WB_TEST_ALLOWED_HOSTS ?? '').split(',').map((h) => h.trim()).filter(Boolean),
    runnerEmail,
    outDir: outDirOf(env),
  };
}

/** Read at call time; never part of KitSettings. */
export function runnerPassword(env: Env = process.env): string {
  return need(env, 'WB_TEST_RUNNER_PASSWORD');
}
