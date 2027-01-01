import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { FreshWorkspace } from './env.ts';
import { KitAssertionError } from './redact.ts';

export interface WbResult {
  code: number;
  json: unknown;
}

// The run's key lives here, not on the FreshWorkspace, so printing or serialising that object never shows it.
const keys = new WeakMap<FreshWorkspace, string>();
export function bindWbKey(fresh: FreshWorkspace, key: string): void {
  keys.set(fresh, key);
}

/** `WB_BIN` (one executable), else node on the repo's CLI. */
export function resolveWbBin(env: Record<string, string | undefined> = process.env): string[] {
  if (env.WB_BIN) return [env.WB_BIN];
  return [process.execPath, repoCli()];
}

// Found from the working directory upwards, not from `import.meta.url`: Playwright loads this file through its CommonJS transform, where import.meta is a syntax error.
function repoCli(): string {
  for (let dir = process.cwd(); ; dir = dirname(dir)) {
    const bin = join(dir, 'packages', 'cli', 'bin', 'wb.mjs');
    if (existsSync(bin)) return bin;
    if (dirname(dir) === dir) throw new KitAssertionError('wb_failed', { step: 'no_cli' });
  }
}

/** Runs `wb <args> --json --dir <copy>`. The key and server go only in the child's env. A non-zero exit throws with the command name only. */
export async function runWb(fresh: FreshWorkspace, args: string[]): Promise<WbResult> {
  const key = keys.get(fresh);
  if (!key) throw new KitAssertionError('wb_failed', { step: 'no_key' });
  const up = fresh.env.toUpperCase();
  const [bin, ...pre] = resolveWbBin();
  const childEnv: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    HOME: fresh.pkgCopy,
    [`WB_API_KEY_${up}`]: key,
    [`WB_SERVER_${up}`]: fresh.serverUrl,
  };
  const command = args[0] ?? 'wb';
  const { code, stdout } = await new Promise<{ code: number; stdout: string }>((resolve, reject) => {
    const child = spawn(bin!, [...pre, ...args, '--json', '--dir', fresh.pkgCopy], { env: childEnv, stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString('utf8')));
    child.on('error', () => reject(new KitAssertionError('wb_failed', { command })));
    child.on('close', (c) => resolve({ code: c ?? 1, stdout: out }));
  });
  if (code !== 0) throw new KitAssertionError('wb_failed', { command, exit: code });
  let json: unknown = null;
  try {
    json = JSON.parse(stdout.trim().split('\n').at(-1) ?? 'null');
  } catch {
    throw new KitAssertionError('wb_failed', { command, reason: 'not_json' });
  }
  return { code, json };
}
