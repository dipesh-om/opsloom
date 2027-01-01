import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { KitAssertionError } from './redact.ts';

export interface RunWorkspace {
  slug: string;
  key: string;
  id: string;
  env: string;
  createdAt: string;
}
export interface RunUser {
  role: string;
  email: string;
  userId: string;
  workspace: string;
}
export interface RunRegistry {
  runId: string;
  workspaces: RunWorkspace[];
  users: RunUser[];
  rows: Record<string, string>;
}

export const newRunId = (): string => randomBytes(4).toString('hex');

export const workspaceName = (runId: string, now: number = Date.now()): string =>
  `wbtest-${Math.floor(now / 1000)}-${runId}`;

const file = (outDir: string): string => join(outDir, 'run.json');

export function writeRun(outDir: string, r: RunRegistry): void {
  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const clean: RunRegistry = {
    runId: r.runId,
    workspaces: r.workspaces.map(({ slug, key, id, env, createdAt }) => ({ slug, key, id, env, createdAt })),
    users: r.users.map(({ role, email, userId, workspace }) => ({ role, email, userId, workspace })),
    rows: { ...r.rows },
  };
  const tmp = `${file(outDir)}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, JSON.stringify(clean, null, 2), { mode: 0o600, flag: 'wx' });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file(outDir));
}

export function readRun(outDir: string): RunRegistry {
  try {
    const r = JSON.parse(readFileSync(file(outDir), 'utf8')) as RunRegistry;
    if (typeof r.runId !== 'string' || !Array.isArray(r.workspaces) || !Array.isArray(r.users) || typeof r.rows !== 'object' || r.rows === null) throw new Error('shape');
    return r;
  } catch {
    throw new KitAssertionError('wb_failed', { step: 'read_run' });
  }
}
