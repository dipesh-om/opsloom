import type { Readable } from 'node:stream';

/** Everything the CLI touches in the outside world, so tests run it in-process. */
/** Runs an external program (the OS keychain tools); the key goes in `input`, never in `args`. */
export type Exec = (cmd: string, args: string[], input?: string) => { ok: boolean; out: string };

export interface Io {
  /** Replaced in tests to observe the keychain calls. */
  exec?: Exec;
  stdout: { write(s: string): unknown };
  stderr: { write(s: string): unknown };
  stdin: Readable & { isTTY?: boolean; setRawMode?: (on: boolean) => unknown };
  env: Record<string, string | undefined>;
  cwd: string;
  home: string;
  platform: NodeJS.Platform;
  /** `false` disables the OS keychain (tests). */
  keychain: boolean;
}

export function processIo(): Io {
  return {
    stdout: process.stdout,
    stderr: process.stderr,
    stdin: process.stdin,
    env: process.env,
    cwd: process.cwd(),
    home: process.env.HOME ?? process.env.USERPROFILE ?? '.',
    platform: process.platform,
    keychain: true,
  };
}
