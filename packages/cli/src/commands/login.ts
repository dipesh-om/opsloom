import type { Io } from '../io.ts';
import { keyVar, saveKey } from '../credentials.ts';
import { resolveEnv, serverOrigin } from '../env.ts';
import { CliError, type Out } from '../output.ts';

/** Reads the key without echo: raw-mode characters on a TTY, else the first line of stdin. */
export function readSecret(io: Io, prompt: string, opts: { keepWhitespace?: boolean } = {}): Promise<string> {
  const { stdin } = io;
  const quietMs = Number.isFinite(Number(io.env.WB_PROMPT_QUIET_MS)) && Number(io.env.WB_PROMPT_QUIET_MS) >= 0 && io.env.WB_PROMPT_QUIET_MS ? Number(io.env.WB_PROMPT_QUIET_MS) : 75;
  return new Promise((resolve, reject) => {
    let buf = '';
    const tty = stdin.isTTY === true && typeof stdin.setRawMode === 'function';
    // a secret prompt (keepWhitespace) on a terminal: after the first line ending, keep reading for a quiet period and refuse if anything else
    // arrives (a multi-line paste). Raw mode stays on meanwhile, so the rest of a paste is swallowed here and neither echoed nor handed to the
    // shell; only bytes that arrive after the quiet period can still reach the shell, which no program can prevent.
    const strict = opts.keepWhitespace === true && tty;
    let timer: NodeJS.Timeout | undefined;
    let first: { eol: string } | undefined;
    let extra = false;
    const done = (v: string | Error): void => {
      if (timer) clearTimeout(timer);
      stdin.off('data', onData);
      stdin.off('end', onEnd);
      if (tty) {
        stdin.setRawMode!(false);
        io.stderr.write('\n');
      }
      stdin.pause();
      if (v instanceof Error) reject(v);
      else resolve(opts.keepWhitespace ? v.replace(/\u001b\[20[01]~/g, '') : v.replace(/\u001b\[20[01]~/g, '').trim());
    };
    const settle = (): void => {
      if (extra) done(new CliError(1, 'more than one line was entered: nothing was stored. Pipe a multi-line value on stdin instead (printf %s "$VALUE" | wb secrets set NAME --env <env>)', 'usage'));
      else done(buf);
    };
    const quiet = (): void => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(settle, quietMs);
    };
    const onEnd = (): void => (first ? settle() : done(buf));
    const onData = (chunk: Buffer | string): void => {
      let s = chunk.toString();
      if (first) {
        // a CR already ended the line: one LF right after it is the second half of CRLF, anything else is more input
        if (first.eol === '\r' && s.startsWith('\n')) {
          s = s.slice(1);
          first.eol = '';
        }
        if (s !== '') extra = true;
        quiet();
        return;
      }
      for (let i = 0; i < s.length; i++) {
        const ch = s[i]!;
        if (ch === '\n' || ch === '\r') {
          if (!strict) return done(buf);
          let rest = s.slice(i + 1);
          first = { eol: ch };
          if (ch === '\r' && rest.startsWith('\n')) {
            rest = rest.slice(1);
            first.eol = '';
          }
          if (rest !== '') extra = true;
          quiet();
          return;
        }
        if (tty && (ch === '\u0003' || ch === '\u0004')) return done(new CliError(1, 'cancelled'));
        if (tty && (ch === '\u007f' || ch === '\b')) buf = buf.slice(0, -1);
        else buf += ch;
      }
      if (!tty && buf.length > 4096) done(new CliError(1, 'input too long'));
    };
    if (tty) {
      io.stderr.write(prompt);
      stdin.setRawMode!(true);
    }
    stdin.on('data', onData);
    stdin.on('end', onEnd);
    stdin.resume();
  });
}

/** The key is stored with the origin of the environment's server (read from `environments/<env>.yaml`), and only ever sent there. */
export async function login(io: Io, out: Out, opts: { env: string; dir: string }): Promise<void> {
  const origin = serverOrigin(resolveEnv(opts.dir, opts.env));
  const key = await readSecret(io, `API key for ${opts.env} (input hidden): `);
  out.guard(key);
  if (!key) throw new CliError(1, 'no key given');
  const saved = saveKey(io, opts.env, key, origin);
  if (saved.warning) out.warn(saved.warning);
  out.result({ command: 'login', env: opts.env, store: saved.store, origin }, [`Saved the key for ${opts.env} (${saved.store}) for ${origin}. In CI set ${keyVar(opts.env)} instead.`]);
}
