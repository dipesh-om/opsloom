import { ConfigSecretListDTOSchema, SECRET_NAME_RE, SECRET_VALUE_MAX_BYTES } from '@wb/types';
import { ConfigClient } from '../client.ts';
import { loadKey } from '../credentials.ts';
import { resolveEnv, serverOrigin } from '../env.ts';
import type { Io } from '../io.ts';
import { CliError, clean, table, type Out } from '../output.ts';
import { readSecret } from './login.ts';

/** The name is validated here, before any file or network access, and is never echoed back when it is wrong (it could be a pasted value). */
export function secretName(name: string | undefined): string {
  if (name === undefined || !SECRET_NAME_RE.test(name)) throw new CliError(1, 'a secret name is 1-64 characters: upper case letters, digits and _, starting with a letter', 'usage');
  return name;
}

/** The piped value: the whole of stdin, with ONE trailing newline (LF or CRLF) removed. Nothing else is trimmed. */
function readPiped(io: Io): Promise<string> {
  const ms = Number(io.env.WB_STDIN_TIMEOUT_MS);
  const limit = Number.isFinite(ms) && ms > 0 ? ms : 120_000;
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let n = 0;
    const { stdin } = io;
    const timer = setTimeout(() => finish(new CliError(1, 'timed out waiting for the value on stdin', 'local_io')), limit);
    const finish = (err?: Error): void => {
      clearTimeout(timer);
      stdin.off('data', onData);
      stdin.off('end', onEnd);
      stdin.off('error', onErr);
      stdin.pause();
      if (err) reject(err);
      else {
        try {
          resolve(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)).replace(/\r?\n$/, ''));
        } catch {
          reject(new CliError(1, 'the value is not valid UTF-8: nothing was sent', 'usage'));
        }
      }
    };
    const onData = (c: Buffer | string): void => {
      const b = typeof c === 'string' ? Buffer.from(c) : c;
      n += b.length;
      if (n > SECRET_VALUE_MAX_BYTES + 2) return finish(new CliError(1, `the value is larger than ${SECRET_VALUE_MAX_BYTES} bytes`, 'usage'));
      chunks.push(b);
    };
    const onEnd = (): void => finish();
    const onErr = (): void => finish(new CliError(1, 'could not read the value from stdin', 'local_io'));
    stdin.on('data', onData);
    stdin.on('end', onEnd);
    stdin.on('error', onErr);
    stdin.resume();
  });
}

/**
 * `wb secrets set NAME --env e`: the value comes from a hidden prompt on a terminal, or from stdin when piped; never from an argument
 * (main.ts refuses any extra argument before this runs). It is sent in the body of one request to the origin the key is pinned to and
 * printed nowhere, and the output guard removes it from anything a server answer might echo.
 */
export async function secretsSet(io: Io, out: Out, opts: { dir: string; env: string; name: string }): Promise<void> {
  const env = resolveEnv(opts.dir, opts.env);
  const loaded = loadKey(io, opts.env, serverOrigin(env));
  out.guard(loaded.key);
  if (loaded.warning) out.warn(loaded.warning);
  const tty = io.stdin.isTTY === true && typeof io.stdin.setRawMode === 'function';
  const value = tty ? await readSecret(io, `Value for ${opts.name} in ${opts.env} (input hidden): `, { keepWhitespace: true }) : await readPiped(io);
  if (value.length >= 8) out.guard(value); // a very short value would mangle every other word of the output; none is ever printed anyway
  if (value === '') throw new CliError(1, 'no value given: an empty secret is refused', 'usage');
  if (Buffer.byteLength(value) > SECRET_VALUE_MAX_BYTES) throw new CliError(1, `the value is larger than ${SECRET_VALUE_MAX_BYTES} bytes`, 'usage');
  await new ConfigClient(env, loaded.key).put<unknown>(`v1/workspaces/${env.workspace}/config/secrets/${opts.name}`, { value });
  out.result({ command: 'secrets set', env: opts.env, name: opts.name, set: true }, [`Set ${opts.name} in ${opts.env}. The value is stored sealed and cannot be read back.`]);
}

/** `wb secrets list --env e`: names, whether set, who changed it and when. The answer is checked against the strict DTO, so a value field makes it a protocol error. */
export async function secretsList(io: Io, out: Out, opts: { dir: string; env: string }): Promise<void> {
  const env = resolveEnv(opts.dir, opts.env);
  const loaded = loadKey(io, opts.env, serverOrigin(env));
  out.guard(loaded.key);
  if (loaded.warning) out.warn(loaded.warning);
  const body = await new ConfigClient(env, loaded.key).get<unknown>(`v1/workspaces/${env.workspace}/config/secrets`);
  const parsed = ConfigSecretListDTOSchema.safeParse(body);
  if (!parsed.success) throw new CliError(1, 'the server answered with a secrets list this CLI does not understand (is it a newer or older server?)', 'protocol');
  const declared = env.secretNames.filter((n) => !parsed.data.some((s) => s.name === n)).map((name) => ({ name, set: false, updatedBy: null, updatedAt: null }));
  const secrets = [...parsed.data, ...declared].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)).map((s) => ({ name: clean(s.name, 80), set: s.set, updatedBy: s.updatedBy === null ? null : clean(s.updatedBy, 80), updatedAt: s.updatedAt === null ? null : clean(s.updatedAt, 40) }));
  out.result({ command: 'secrets list', env: opts.env, secrets }, secrets.length === 0 ? [`No secrets are set in ${opts.env}.`] : table(['NAME', 'SET', 'UPDATED BY', 'UPDATED AT'], secrets.map((s) => [s.name, s.set ? 'yes' : 'no', s.updatedBy ?? '-', s.updatedAt ?? '-'])));
}
