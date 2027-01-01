import type { Io } from './io.ts';

/**
 * Spec section 8: 0 ok, 1 blocked, 2 warnings with `--strict`, 3 drift. Every failure of these commands (usage, credentials, server, network,
 * unsafe paths, lint errors) is "blocked": exit 1, told apart by the `reason` of the `--json` error and by the message.
 */
export type ExitCode = 0 | 1 | 2 | 3;

/** Why a command was blocked (the `reason` field of the `--json` error). */
export type Reason = 'usage' | 'config' | 'credentials' | 'auth_refused' | 'network' | 'server_error' | 'protocol' | 'unsafe_path' | 'local_io' | 'lint' | 'tests_failed' | 'internal';

/** Server-chosen text is printed without control characters (no terminal escapes, no line breaks) and without bidi controls and zero-width marks (no reordered or hidden text). */
export const clean = (s: string, max = 200): string => s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g, ' ').slice(0, max);

const KEY_LIKE_RE = /wb_(?:live|test)_[A-Za-z0-9_]*/gi;

/** A failure that ends the command with a message and an exit code. The message never holds a key. */
export class CliError extends Error {
  readonly code: ExitCode;
  readonly reason: Reason;
  constructor(code: ExitCode, message: string, reason: Reason = 'usage') {
    super(message);
    this.code = code;
    this.reason = reason;
  }
}

/** Prints human text or one JSON object, and removes every known secret from anything it prints. */
export class Out {
  readonly json: boolean;
  readonly #io: Io;
  readonly #secrets = new Set<string>();

  constructor(io: Io, json: boolean) {
    this.#io = io;
    this.json = json;
  }

  /** Registers a value that must never appear in any output. */
  guard(secret: string | undefined): void {
    if (secret) this.#secrets.add(secret);
  }

  redact(s: string): string {
    let r = s.replace(KEY_LIKE_RE, '[redacted]');
    for (const k of this.#secrets) r = r.split(k).join('[redacted]');
    return r;
  }

  /** JSON with every string value redacted (never the serialised text, so the document stays valid). */
  #json(v: unknown): string {
    return JSON.stringify(v, (_k, x: unknown) => (typeof x === 'string' ? this.redact(x) : x));
  }

  info(s: string): void {
    if (!this.json) this.#io.stdout.write(`${this.redact(s)}\n`);
  }

  warn(s: string): void {
    this.#io.stderr.write(`warning: ${this.redact(s)}\n`);
  }

  /** The command result: the JSON object under `--json`, else the human lines. */
  result(data: Record<string, unknown>, human: string[]): void {
    if (this.json) this.#io.stdout.write(`${this.#json({ ok: true, ...data })}\n`);
    else for (const l of human) this.#io.stdout.write(`${this.redact(l)}\n`);
  }

  fail(code: ExitCode, message: string, data: Record<string, unknown> = {}, reason: Reason = 'usage'): ExitCode {
    if (this.json) this.#io.stdout.write(`${this.#json({ ok: false, ...data, error: { exit: code, reason, message } })}\n`);
    else this.#io.stderr.write(`error: ${this.redact(message)}\n`);
    return code;
  }
}

/** A left-aligned text table. */
export function table(head: string[], rows: string[][]): string[] {
  const w = head.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)));
  const line = (r: string[]): string => r.map((c, i) => c.padEnd(w[i]!)).join('  ').trimEnd();
  return [line(head), ...rows.map(line)];
}
