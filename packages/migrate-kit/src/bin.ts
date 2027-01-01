// The process side of `migrate`: run `main`, let its output reach the pipe, then leave. `main` has already finished its work (run.end logged,
// the control-database writes awaited, the sources and the control client closed) when it returns, so nothing below can cut a write short.
// If some handle outside the kit's reach still keeps node alive (a driver socket or timer that did not close), the process would sit there
// with no CPU and no exit code, and the caller (rehearse.sh) would never learn that the run ended. So: the exit code is set first, node is
// given a bounded moment to leave on its own, and only after that bound is `exit` called. The timer is unref'd, so it never keeps a clean
// process alive by itself.

import { main as cliMain } from './cli.ts';

export const EXIT_GRACE_MS = 5_000;

export interface BinOptions {
  main?: (argv: string[]) => Promise<number>;
  exit?: (code: number) => void;
  graceMs?: number;
}

export async function runBin(argv: string[], o: BinOptions = {}): Promise<number> {
  const exit = o.exit ?? ((code: number) => process.exit(code));
  let code = 1; // an escaped throw is a failure, never a 0
  try {
    code = await (o.main ?? cliMain)(argv);
  } catch {
    process.stderr.write('migrate: failed\n'); // the reason may hold a url or a row: it is not printed
  }
  process.exitCode = code;
  setTimeout(() => exit(code), o.graceMs ?? EXIT_GRACE_MS).unref(); // set before the drain: a pipe nobody reads must not hold the exit back
  await Promise.all([drain(process.stdout), drain(process.stderr)]);
  return code;
}

/** resolves once everything written so far has been handed to the pipe */
const drain = (s: NodeJS.WriteStream): Promise<void> => new Promise((ok) => (s.write('', () => ok())));
