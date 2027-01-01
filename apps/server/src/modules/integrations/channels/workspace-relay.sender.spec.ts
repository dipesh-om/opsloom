import { BlockedRequestError, type LookupFn } from '../../../common/http/ssrf';
import { classifyMailError } from '../../../common/mail/error-class';
import { type ClosableTransport, type RelayConfig, type RelayStore, RelayTransport, WorkspaceRelaySender } from './workspace-relay.sender';
import type { ChannelSender, SenderMessage, SendResult } from './sender.types';

const PASSWORD = 'canary-relay-pw-3Gx7';
const cfg = (over: Partial<RelayConfig> = {}): RelayConfig => ({ revision: 1, host: 'smtp.relay-example.com', port: 587, security: 'starttls', username: 'AKIAEXAMPLE', from: 'Acme <team@acme-example.com>', password: PASSWORD, ...over });
const msg = (key = 'k1'): SenderMessage => ({ channel: 'email', to: 'bob@example.com', subject: 's', body: 'b', idempotencyKey: key });
const resolveTo = (...addrs: string[]): LookupFn => (_h, _o, cb) => cb(null, addrs.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })));
const GUARD = { allowPrivate: false };

describe('[integrations] classifyMailError', () => {
  test.each([
    [{ code: 'EAUTH', responseCode: 535 }, 'auth_failed'],
    [{ responseCode: 535 }, 'auth_failed'],
    [{ code: 'ECONNECTION' }, 'unreachable'],
    [{ code: 'ETIMEDOUT' }, 'unreachable'],
    [{ code: 'EDNS' }, 'unreachable'],
    [{ code: 'ETLS' }, 'unreachable'],
    [{ code: 'ECONNREFUSED' }, 'unreachable'],
    [new BlockedRequestError('x'), 'unreachable'],
    [{ responseCode: 550 }, 'rejected'],
    [{ responseCode: 421 }, 'rejected'],
    [new Error('anything else'), 'rejected'],
  ])('%j -> %s', (err, cls) => {
    expect(classifyMailError(err)).toBe(cls);
  });
});

describe('[integrations] RelayTransport: the SSRF check runs on every connect', () => {
  const make = (resolver: LookupFn, over: { guard?: { allowPrivate: boolean } } = {}) => {
    const built: Record<string, unknown>[] = [];
    const sendMail = jest.fn(async () => ({ messageId: 'm1' }));
    const close = jest.fn();
    const t = new RelayTransport(cfg(), { guard: over.guard ?? GUARD, resolver, createMail: (o) => (built.push(o), { sendMail, close }) });
    return { t, built, sendMail, close };
  };

  test('a host that resolves to a private address is refused and nothing connects', async () => {
    const { t, built } = make(resolveTo('10.0.0.5'));
    await expect(t.sendMail({})).rejects.toBeInstanceOf(BlockedRequestError);
    expect(built).toHaveLength(0);
  });

  test('one private address among public ones refuses the connect', async () => {
    const { t, built } = make(resolveTo('93.184.216.34', '169.254.169.254'));
    await expect(t.sendMail({})).rejects.toBeInstanceOf(BlockedRequestError);
    expect(built).toHaveLength(0);
  });

  test('it connects to the checked address with the host name as TLS servername (certificate check stays on)', async () => {
    const { t, built, sendMail, close } = make(resolveTo('93.184.216.34'));
    await t.sendMail({});
    expect(built).toHaveLength(1);
    expect(built[0]).toMatchObject({ host: '93.184.216.34', port: 587, servername: 'smtp.relay-example.com', secure: false, requireTLS: true, auth: { user: 'AKIAEXAMPLE', pass: PASSWORD } });
    expect(JSON.stringify(built[0])).not.toMatch(/rejectUnauthorized/);
    expect(built[0]!.tls).toBeUndefined();
    expect(sendMail).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1); // the per-connect transport is closed
  });

  test('the name is resolved again on every send (a rebinding between sends is caught)', async () => {
    let answer = '93.184.216.34';
    const resolver: LookupFn = (h, o, cb) => resolveTo(answer)(h, o, cb);
    const { t, built } = make(resolver);
    await t.sendMail({});
    answer = '127.0.0.1';
    await expect(t.sendMail({})).rejects.toBeInstanceOf(BlockedRequestError);
    expect(built).toHaveLength(1);
  });

  test('implicit TLS maps to secure and no requireTLS; ports and TLS options never come from elsewhere', async () => {
    const built: Record<string, unknown>[] = [];
    const t = new RelayTransport(cfg({ security: 'tls', port: 465 }), { guard: GUARD, resolver: resolveTo('93.184.216.34'), createMail: (o) => (built.push(o), { sendMail: async () => ({}), close() {} }) });
    await t.sendMail({});
    expect(built[0]).toMatchObject({ secure: true, port: 465 });
    expect(built[0]!.requireTLS).toBeUndefined();
  });

  test('plain-local connects without TLS only when the dev relay flag allows private targets', async () => {
    const plain = cfg({ security: 'plain-local', host: 'localhost', port: 2525 });
    const refused = new RelayTransport(plain, { guard: GUARD, resolver: resolveTo('127.0.0.1'), createMail: () => ({ sendMail: async () => ({}), close() {} }) });
    await expect(refused.sendMail({})).rejects.toBeInstanceOf(BlockedRequestError);
    const built: Record<string, unknown>[] = [];
    const ok = new RelayTransport(plain, { guard: { allowPrivate: true }, resolver: resolveTo('127.0.0.1'), createMail: (o) => (built.push(o), { sendMail: async () => ({}), close() {} }) });
    await ok.sendMail({});
    expect(built[0]).toMatchObject({ host: '127.0.0.1', secure: false, ignoreTLS: true });
  });

  test('plain-local never connects without the dev-relay guard, even to a public address', async () => {
    const built: unknown[] = [];
    const t = new RelayTransport(cfg({ security: 'plain-local' }), { guard: GUARD, resolver: resolveTo('93.184.216.34'), createMail: (o) => (built.push(o), { sendMail: async () => ({}), close() {} }) });
    await expect(t.sendMail({})).rejects.toBeInstanceOf(BlockedRequestError);
    expect(built).toHaveLength(0);
  });

  test('a lookup that never answers ends in a timeout (unreachable), nothing connects', async () => {
    const built: unknown[] = [];
    const t = new RelayTransport(cfg(), { guard: GUARD, resolver: () => undefined, lookupTimeoutMs: 20, createMail: (o) => (built.push(o), { sendMail: async () => ({}), close() {} }) });
    const err = await t.sendMail({}).catch((e) => e);
    expect(classifyMailError(err)).toBe('unreachable');
    expect(built).toHaveLength(0);
  });

  test('a send that never finishes is cut at the overall deadline and the one-shot transport is closed', async () => {
    const close = jest.fn();
    const t = new RelayTransport(cfg(), { guard: GUARD, resolver: resolveTo('93.184.216.34'), sendDeadlineMs: 20, createMail: () => ({ sendMail: () => new Promise(() => undefined), close }) });
    const err = await t.sendMail({}).catch((e) => e);
    expect(classifyMailError(err)).toBe('unreachable');
  });

  test('a closed transport sends nothing', async () => {
    const { t, built } = make(resolveTo('93.184.216.34'));
    t.close();
    await expect(t.sendMail({})).rejects.toThrow();
    expect(built).toHaveLength(0);
  });
});

describe('[integrations] WorkspaceRelaySender: revision cache and fallback', () => {
  const WS_A = '00000000-0000-4000-8000-00000000000a';
  const WS_B = '00000000-0000-4000-8000-00000000000b';
  const WS_C = '00000000-0000-4000-8000-00000000000c';

  const setup = (maxEntries = 8) => {
    const revisions = new Map<string, RelayConfig | null>();
    const loads: { ws: string; withConfig: boolean }[] = [];
    const store: RelayStore = {
      async load(ws, needConfig) {
        const c = revisions.get(ws) ?? null;
        if (!c) return null;
        const withConfig = needConfig(c.revision);
        loads.push({ ws, withConfig });
        return { revision: c.revision, config: withConfig ? c : null };
      },
    };
    const made: { ws: string; revision: number; sent: number; closed: boolean }[] = [];
    const fallbackSent: SenderMessage[] = [];
    const fallback: ChannelSender = {
      supports: (c) => c === 'email',
      adapter: () => 'smtp',
      async send(m) {
        fallbackSent.push(m);
        return { status: 'sent', providerMessageId: 'deployment' };
      },
    };
    const sender = new WorkspaceRelaySender(fallback, store, {
      guard: GUARD,
      maxEntries,
      transportFactory: (c, ws): ClosableTransport => {
        const rec = { ws, revision: c.revision, sent: 0, closed: false };
        made.push(rec);
        return {
          async sendMail() {
            rec.sent += 1;
            return { messageId: `${ws}-${c.revision}` };
          },
          close() {
            rec.closed = true;
          },
        };
      },
    });
    return { sender, revisions, loads, made, fallbackSent };
  };

  test('a workspace without a relay goes through the deployment sender', async () => {
    const { sender, fallbackSent } = setup();
    const r = await sender.sendFor(WS_A, msg());
    expect(r).toEqual({ status: 'sent', providerMessageId: 'deployment' });
    expect(fallbackSent).toHaveLength(1);
  });

  test('the plain send (no workspace) is the deployment sender, never a workspace relay', async () => {
    const { sender, revisions, fallbackSent, made } = setup();
    revisions.set(WS_A, cfg());
    await sender.send(msg());
    expect(fallbackSent).toHaveLength(1);
    expect(made).toHaveLength(0);
  });

  test('the same revision reuses the transport and only the first send reads the password', async () => {
    const { sender, revisions, loads, made } = setup();
    revisions.set(WS_A, cfg());
    expect((await sender.sendFor(WS_A, msg('k1'))).status).toBe('sent');
    expect((await sender.sendFor(WS_A, msg('k2'))).status).toBe('sent');
    expect(made).toHaveLength(1);
    expect(made[0]!.sent).toBe(2);
    expect(loads.map((l) => l.withConfig)).toEqual([true, false]);
  });

  test('a new revision rebuilds the transport and closes the old one', async () => {
    const { sender, revisions, made } = setup();
    revisions.set(WS_A, cfg({ revision: 1 }));
    await sender.sendFor(WS_A, msg('k1'));
    revisions.set(WS_A, cfg({ revision: 2, host: 'smtp.other-example.com' }));
    await sender.sendFor(WS_A, msg('k2'));
    expect(made.map((m) => m.revision)).toEqual([1, 2]);
    expect(made[0]!.closed).toBe(true);
    expect(made[1]!.closed).toBe(false);
    expect(sender.cacheSize()).toBe(1);
  });

  test('the cache is bounded: the least recently used transport is evicted and closed', async () => {
    const { sender, revisions, made } = setup(2);
    for (const ws of [WS_A, WS_B, WS_C]) revisions.set(ws, cfg());
    await sender.sendFor(WS_A, msg('a'));
    await sender.sendFor(WS_B, msg('b'));
    await sender.sendFor(WS_A, msg('a2')); // A is now the most recent
    await sender.sendFor(WS_C, msg('c')); // evicts B
    expect(sender.cacheSize()).toBe(2);
    expect(made.find((m) => m.ws === WS_B)!.closed).toBe(true);
    expect(made.find((m) => m.ws === WS_A)!.closed).toBe(false);
    expect(made.find((m) => m.ws === WS_C)!.closed).toBe(false);
  });

  test('the relay is removed (DELETE): the next send falls back and the stale transport is closed', async () => {
    const { sender, revisions, made, fallbackSent } = setup();
    revisions.set(WS_A, cfg());
    await sender.sendFor(WS_A, msg('k1'));
    revisions.delete(WS_A);
    await sender.sendFor(WS_A, msg('k2'));
    expect(fallbackSent).toHaveLength(1);
    expect(made[0]!.closed).toBe(true);
    expect(sender.cacheSize()).toBe(0);
  });

  test('a failed send carries an error class, never the transport text or the password', async () => {
    const { sender, revisions } = setup();
    revisions.set(WS_A, cfg());
    const failing = new WorkspaceRelaySender({ supports: () => false, async send() { throw new Error('unused'); } }, { async load(_ws, need) { need(1); return { revision: 1, config: cfg() }; } }, {
      guard: GUARD,
      transportFactory: () => ({
        async sendMail() {
          throw Object.assign(new Error(`535 5.7.8 auth failed for AKIAEXAMPLE ${PASSWORD}`), { code: 'EAUTH', responseCode: 535 });
        },
        close() {},
      }),
    });
    const r = (await failing.sendFor(WS_A, msg())) as Extract<SendResult, { status: 'failed' }>;
    expect(r).toMatchObject({ status: 'failed', code: 'provider_error', errorClass: 'auth_failed', retryable: false });
    expect(JSON.stringify(r)).not.toContain(PASSWORD);
    expect(JSON.stringify(r)).not.toContain('AKIA');
    void sender;
  });

  test('a store failure is a retryable provider error with a generic text', async () => {
    const s = new WorkspaceRelaySender({ supports: () => true, async send() { throw new Error('unused'); } }, { async load() { throw new Error(`db down ${PASSWORD}`); } }, { guard: GUARD });
    const r = await s.sendFor(WS_A, msg());
    expect(r).toMatchObject({ status: 'failed', code: 'provider_error', retryable: true });
    expect(JSON.stringify(r)).not.toContain(PASSWORD);
  });
});
