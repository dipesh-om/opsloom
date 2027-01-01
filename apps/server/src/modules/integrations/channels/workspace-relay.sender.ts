import { createTransport } from 'nodemailer';
import { assertPublicHost, BlockedRequestError, type GuardOptions, type LookupFn } from '../../../common/http/ssrf';
import { classifyMailError } from '../../../common/mail/error-class';
import { MAIL_TIMEOUTS } from '../../../common/mail/mail-config';
import { SmtpSender, type MailTransport } from './smtp.sender';
import { type ChannelSender, type SenderChannel, type SenderMessage, type SendResult, type WorkspaceChannelSender, validateMessage } from './sender.types';

// A7 part 2: a workspace's own SMTP relay as a sender. `send` (no workspace) is always the deployment sender; only `sendFor(ws, m)`,
// called by the delivery worker with `msg.workspaceId`, can reach a workspace relay. The identity module never sees this class.

export interface RelayConfig {
  revision: number;
  host: string;
  port: number;
  security: 'tls' | 'starttls' | 'plain-local';
  username: string | null;
  from: string;
  /** Opened from the sealed secret; null when none is stored. Never logged, never returned. */
  password: string | null;
}

/** Reads the workspace's relay in the caller's own workspace transaction; `config` is read (and the password opened) only when `needConfig(revision)`. */
export interface RelayStore {
  load(ws: string, needConfig: (revision: number) => boolean): Promise<{ revision: number; config: RelayConfig | null } | null>;
}

export interface ClosableTransport extends MailTransport {
  close(): void;
}

interface Mail {
  sendMail(options: Record<string, unknown>): Promise<{ messageId?: string }>;
  close(): void;
}

/** The name lookup may take this long, and one whole send (lookup, connect, TLS, AUTH, message) this long: a slow resolver or relay cannot hold a delivery job. */
export const LOOKUP_TIMEOUT_MS = 5_000;
export const SEND_DEADLINE_MS = 30_000;

const timedOut = (): Error => Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' });

function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(timedOut()), ms);
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

export interface RelayTransportDeps {
  guard: GuardOptions;
  /** Test seams for the two limits above. */
  lookupTimeoutMs?: number;
  sendDeadlineMs?: number;
  resolver?: LookupFn;
  /** Test seam: builds the one-shot nodemailer transport. */
  createMail?: (options: Record<string, unknown>) => Mail;
}

/**
 * The transport of one (workspace, revision). It holds the relay settings and, for EVERY send, resolves the host and runs the SSRF
 * guard on all addresses (`assertPublicHost`), then connects to the checked address with the host name as the TLS servername, so the
 * certificate is still verified against the name and a DNS change between the check and the connect (or between two sends) cannot
 * redirect the mail. TLS options are never taken from input. The nodemailer transport is one-shot (no pool, closed after the send).
 */
export class RelayTransport implements ClosableTransport {
  #closed = false;
  readonly #createMail: (options: Record<string, unknown>) => Mail;

  constructor(
    private readonly cfg: RelayConfig,
    private readonly deps: RelayTransportDeps,
  ) {
    this.#createMail = deps.createMail ?? ((o) => createTransport(o) as unknown as Mail);
  }

  sendMail(options: Record<string, unknown>): Promise<{ messageId?: string }> {
    return within(this.#send(options), this.deps.sendDeadlineMs ?? SEND_DEADLINE_MS);
  }

  async #send(options: Record<string, unknown>): Promise<{ messageId?: string }> {
    if (this.#closed) throw Object.assign(new Error('transport closed'), { code: 'ECONNECTION' });
    const { cfg } = this;
    // plain text on the wire is for the dev relay only: the guard allows private targets in exactly that case
    if (cfg.security === 'plain-local' && !this.deps.guard.allowPrivate) throw new BlockedRequestError('plain-local relay is not allowed here');
    const [address] = await within(assertPublicHost(cfg.host, this.deps.guard, this.deps.resolver), this.deps.lookupTimeoutMs ?? LOOKUP_TIMEOUT_MS);
    if (address === undefined) throw new BlockedRequestError('no address');
    const mail = this.#createMail({
      host: address,
      port: cfg.port,
      servername: cfg.host,
      secure: cfg.security === 'tls',
      ...(cfg.security === 'starttls' ? { requireTLS: true } : {}),
      ...(cfg.security === 'plain-local' ? { ignoreTLS: true } : {}),
      ...(cfg.username !== null && cfg.password !== null ? { auth: { user: cfg.username, pass: cfg.password } } : {}),
      ...MAIL_TIMEOUTS,
    });
    try {
      return await mail.sendMail(options);
    } finally {
      mail.close();
    }
  }

  close(): void {
    this.#closed = true;
  }
}

export interface WorkspaceRelayOptions {
  guard: GuardOptions;
  resolver?: LookupFn;
  /** Transports kept (least recently used evicted and closed). Default 64. */
  maxEntries?: number;
  /** Test seam. */
  transportFactory?: (cfg: RelayConfig, ws: string) => ClosableTransport;
}

const GENERIC: SendResult = { status: 'failed', code: 'provider_error', error: 'the relay did not accept the message', retryable: true };

export class WorkspaceRelaySender implements WorkspaceChannelSender {
  /** key = `<ws>:<revision>`; a Map's insertion order is the recency order. */
  readonly #cache = new Map<string, { sender: SmtpSender; transport: ClosableTransport }>();
  readonly #max: number;

  constructor(
    private readonly fallback: ChannelSender,
    private readonly store: RelayStore,
    private readonly opts: WorkspaceRelayOptions,
  ) {
    this.#max = opts.maxEntries ?? 64;
  }

  supports(channel: SenderChannel): boolean {
    return this.fallback.supports(channel);
  }

  adapter(channel: SenderChannel): 'smtp' | 'nest' | 'log' | null {
    return this.fallback.adapter?.(channel) ?? null;
  }

  /** No workspace: the deployment's sender. */
  send(m: SenderMessage): Promise<SendResult> {
    return this.fallback.send(m);
  }

  cacheSize(): number {
    return this.#cache.size;
  }

  async sendFor(ws: string, m: SenderMessage): Promise<SendResult> {
    if (m.channel !== 'email') return this.fallback.send(m);
    const invalid = validateMessage(m);
    if (invalid) return { status: 'failed', code: 'invalid_message', error: invalid, retryable: false };
    let entry: { sender: SmtpSender; transport: ClosableTransport } | undefined;
    try {
      // the revision is read from the database on every send (another process may have changed the settings)
      let loaded = await this.store.load(ws, (rev) => !this.#cache.has(`${ws}:${rev}`));
      // the transport of that revision was dropped by a concurrent send between the check and now: read the settings again
      if (loaded !== null && loaded.config === null && !this.#cache.has(`${ws}:${loaded.revision}`)) loaded = await this.store.load(ws, () => true);
      if (loaded === null) {
        this.#dropWorkspace(ws, null);
        return this.fallback.send(m);
      }
      const key = `${ws}:${loaded.revision}`;
      entry = this.#cache.get(key);
      if (entry) {
        this.#cache.delete(key);
        this.#cache.set(key, entry); // most recent
      } else {
        if (loaded.config === null) return GENERIC; // evicted between the revision read and now: retry
        const transport = this.opts.transportFactory?.(loaded.config, ws) ?? new RelayTransport(loaded.config, { guard: this.opts.guard, resolver: this.opts.resolver });
        entry = { sender: new SmtpSender(transport, loaded.config.from), transport };
        this.#dropWorkspace(ws, loaded.revision);
        this.#cache.set(key, entry);
        while (this.#cache.size > this.#max) {
          const [oldest, victim] = this.#cache.entries().next().value as [string, { transport: ClosableTransport }];
          this.#cache.delete(oldest);
          victim.transport.close();
        }
      }
    } catch {
      return GENERIC; // the store's text could carry anything
    }
    return entry.sender.send(m);
  }

  /** Closes and forgets this workspace's transports other than the one of `keep` (a new revision, or none left). */
  #dropWorkspace(ws: string, keep: number | null): void {
    for (const [k, e] of this.#cache) {
      if (k.startsWith(`${ws}:`) && k !== `${ws}:${keep}`) {
        this.#cache.delete(k);
        e.transport.close();
      }
    }
  }
}
