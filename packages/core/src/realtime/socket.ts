// The browser side of the socket.io realtime gateway (design §10.3-10.6; server:
// apps/server/src/modules/realtime/realtime.gateway.ts).
//
// - ONE socket per page, created lazily on the first `subscribe` from the injected configuration (`configureRealtime`),
//   so nothing connects until something subscribes.
// - `subscribe(topic, event, handler, onResync)` is reference counted per topic: `subscribe {topic}` is emitted once per
//   topic and `unsubscribe` when the last subscriber leaves.
// - After a drop every topic is subscribed again and then each `onResync` runs (events may have been missed: refetch).
//   The first connect never resyncs.
// - An ack `{ok:false}` or a `subscription_revoked` leaves the topic failed (no membership on the server); it is tried
//   again on the next window focus or on the next subscriber.
// - `connect_error` (`unauthenticated`, ...) and a server-side disconnect (`token_expired`) do not reconnect by
//   themselves: a back-off timer calls `connect()`, and the `auth` callback fetches a fresh token every time.
// - `auth:refresh {token}` is sent 60 s before the token's `exp` (read from the JWT payload, not verified).
// Payloads are ids only plus the `topic` the server adds; an event goes to that topic's handlers (to all handlers of the event name if it has no topic).
import { io as socketIo } from "socket.io-client";

export type RealtimeStatus = "connecting" | "live" | "offline";

export type RealtimeConfig = {
  /** The platform (API) origin: the socket connects to it directly. */
  url: string;
  getAccessToken: () => Promise<string | null>;
};

/** The part of a socket.io-client `Socket` used here (a fake in tests). */
export interface SocketLike {
  connected: boolean;
  /** false after a refusal or server-side disconnect that socket.io does not retry. */
  active?: boolean;
  on(event: string, fn: (...args: any[]) => void): unknown;
  emit(event: string, ...args: any[]): unknown;
  /** Acked emits made through it call back `(err, ack)`; `err` is set when no ack arrives in time. */
  timeout(ms: number): { emit(event: string, ...args: any[]): unknown };
  connect(): unknown;
  disconnect(): unknown;
}
export type SocketOptions = {
  path: string;
  transports: string[];
  auth: (cb: (data: { token: string }) => void) => void;
};

export type RealtimeDeps = {
  io?: (url: string, opts: SocketOptions) => SocketLike;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
  now?: () => number;
  /** Where `focus` is listened to; defaults to `window` when there is one. */
  focusTarget?: { addEventListener(type: "focus", fn: () => void): void; removeEventListener(type: "focus", fn: () => void): void } | null;
};

export type SubscribeOptions = { onStatus?: (status: RealtimeStatus) => void };

export const REFRESH_LEAD_MS = 60_000;
/** A token already inside the lead window is refreshed after this long, so a stale token source cannot spin. */
export const REFRESH_MIN_DELAY_MS = 5_000;
/** Largest delay setTimeout honours (2^31-1 ms); a larger one fires immediately. */
const MAX_TIMER_MS = 2 ** 31 - 1;
/** How long a `subscribe` ack may take before the join counts as failed. */
export const ACK_TIMEOUT_MS = 10_000;
export const RECONNECT_BASE_MS = 1_000;
export const RECONNECT_MAX_MS = 30_000;

/** `exp` (seconds) of a JWT, read from its payload without verifying it; null if absent or malformed. */
export function decodeJwtExp(token: string): number | null {
  const part = token.split(".")[1];
  if (!part) return null;
  try {
    const b64 = part.replace(/-/g, "+").replace(/_/g, "/");
    const json = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
    const exp = (JSON.parse(json) as { exp?: unknown }).exp;
    return typeof exp === "number" && Number.isFinite(exp) ? exp : null;
  } catch {
    return null;
  }
}

type Sub = { event: string; handler: (payload: any) => void; onResync?: () => void; onStatus?: (s: RealtimeStatus) => void };
type TopicState = "idle" | "pending" | "joined" | "failed";
type Entry = { subs: Set<Sub>; state: TopicState; broken: boolean; status: RealtimeStatus; retryTimer: unknown; retries: number };

function safely(fn: () => void) {
  try {
    fn();
  } catch {
    /* one subscriber's failure must not stop the others */
  }
}

export function createRealtime(getConfig: () => RealtimeConfig, deps: RealtimeDeps = {}) {
  const makeSocket = deps.io ?? ((url, opts) => socketIo(url, opts as never) as unknown as SocketLike);
  const setT = deps.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
  const clearT = deps.clearTimeout ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const now = deps.now ?? (() => Date.now());
  const focusTarget = deps.focusTarget === undefined ? (typeof window === "undefined" ? null : window) : deps.focusTarget;

  const entries = new Map<string, Entry>();
  const eventsListened = new Set<string>();
  let socket: SocketLike | null = null;
  let hasConnected = false;
  let tokenExp: number | null = null; // seconds, of the token the handshake used
  let refreshTimer: unknown = null;
  let reconnectTimer: unknown = null;
  /** Signed out (no token): the socket is left down until a focus or a new subscriber, instead of retrying forever. */
  let suspended = false;
  let attempts = 0;

  function setStatus(e: Entry, s: RealtimeStatus) {
    if (e.status === s) return;
    e.status = s;
    for (const sub of [...e.subs]) if (sub.onStatus) safely(() => sub.onStatus!(s));
  }

  function resync(e: Entry) {
    for (const sub of [...e.subs]) if (sub.onResync) safely(() => sub.onResync!());
  }

  function join(topic: string, e: Entry) {
    if (!socket || !socket.connected || e.state === "pending" || e.state === "joined" || e.subs.size === 0) return;
    e.state = "pending";
    socket.timeout(ACK_TIMEOUT_MS).emit("subscribe", { topic }, (err: unknown, ack: { ok: boolean; code?: string } | undefined) => {
      if (entries.get(topic) !== e || e.state !== "pending") return; // left, revoked or dropped meanwhile
      if (!err && ack && ack.ok === true) {
        clearRetry(e);
        e.retries = 0;
        e.state = "joined";
        const missed = e.broken;
        e.broken = false;
        setStatus(e, "live");
        if (missed) resync(e);
      } else {
        e.state = "failed";
        e.broken = true;
        setStatus(e, "offline");
        // Rate limits and a timeout are transient: retry with back-off. forbidden / not_found wait for a focus or a new subscriber.
        if (err || ack?.code === "rate_limited" || ack?.code === "limit_exceeded") scheduleRetry(topic, e);
      }
    });
  }

  function clearRetry(e: Entry) {
    if (e.retryTimer !== null) clearT(e.retryTimer);
    e.retryTimer = null;
  }

  function scheduleRetry(topic: string, e: Entry) {
    if (e.retryTimer !== null) return;
    const delay = Math.min(RECONNECT_BASE_MS * 2 ** e.retries, RECONNECT_MAX_MS);
    e.retries++;
    e.retryTimer = setT(() => {
      e.retryTimer = null;
      if (entries.get(topic) !== e || e.state !== "failed") return;
      e.state = "idle";
      join(topic, e);
    }, delay);
  }

  function dropAll() {
    for (const e of entries.values()) {
      clearRetry(e);
      e.state = "idle";
      e.broken = true;
      setStatus(e, "offline");
    }
  }

  function clearRefresh() {
    if (refreshTimer !== null) clearT(refreshTimer);
    refreshTimer = null;
  }

  function scheduleReconnect() {
    if (reconnectTimer !== null || !socket) return;
    const delay = Math.min(RECONNECT_BASE_MS * 2 ** attempts, RECONNECT_MAX_MS);
    attempts++;
    reconnectTimer = setT(() => {
      reconnectTimer = null;
      if (entries.size > 0) socket?.connect();
    }, delay);
  }

  function scheduleRefresh() {
    clearRefresh();
    if (tokenExp === null) return;
    // capped at the largest setTimeout delay (2^31-1 ms): a larger one fires at once in browsers
    const delay = Math.min(Math.max(tokenExp * 1000 - REFRESH_LEAD_MS - now(), REFRESH_MIN_DELAY_MS), MAX_TIMER_MS);
    refreshTimer = setT(() => void refresh(), delay);
  }

  async function refresh() {
    refreshTimer = null;
    const s = socket;
    if (!s || !s.connected) return;
    let token: string | null = null;
    try {
      token = await getConfig().getAccessToken();
    } catch {
      token = null;
    }
    if (!s.connected) return; // dropped while the token was fetched: the next connect schedules a refresh again
    if (!token) {
      // Signed out or no session (e.g. in another tab): drop the socket now rather than stay subscribed until the
      // server's exp + grace, and stay down until a focus or a new subscriber retries.
      suspended = true;
      s.disconnect();
      return;
    }
    s.emit("auth:refresh", { token }, (ack: { ok: boolean } | undefined) => {
      if (socket !== s || !s.connected) return;
      if (ack && ack.ok === true) {
        tokenExp = decodeJwtExp(token!);
        scheduleRefresh();
      } else {
        // Refused (another user, or an invalid token): reconnect, which runs the auth callback again.
        s.disconnect();
        scheduleReconnect();
      }
    });
  }

  function onFocus() {
    if (!socket) return;
    suspended = false;
    if (!socket.connected && socket.active === false && reconnectTimer === null) socket.connect();
    for (const [topic, e] of entries) {
      if (e.state === "failed") {
        clearRetry(e);
        e.state = "idle";
      }
      // Events may have been missed while it was down. Connected: the join's ack resyncs (once); otherwise resync now.
      if (socket.connected) join(topic, e);
      else if (e.broken) resync(e);
    }
  }

  function ensureSocket(): SocketLike {
    if (socket) return socket;
    const cfg = getConfig();
    const s = makeSocket(cfg.url, {
      path: "/v1/realtime",
      transports: ["websocket"],
      auth: (cb) => {
        void Promise.resolve()
          .then(() => getConfig().getAccessToken())
          .catch(() => null)
          .then((token) => {
            tokenExp = token ? decodeJwtExp(token) : null;
            cb({ token: token ?? "" });
          });
      },
    });
    socket = s;
    s.on("connect", () => {
      attempts = 0;
      suspended = false;
      const resumed = hasConnected;
      hasConnected = true;
      scheduleRefresh();
      for (const [topic, e] of entries) {
        if (resumed) e.broken = true;
        e.state = "idle";
        join(topic, e);
      }
    });
    s.on("disconnect", (reason?: string) => {
      clearRefresh();
      dropAll();
      // socket.io retries transport losses itself; a server-initiated disconnect (token_expired) it does not.
      if (!suspended && (reason === "io server disconnect" || s.active === false)) scheduleReconnect();
    });
    s.on("connect_error", () => {
      clearRefresh();
      dropAll();
      // A refusal from the handshake middleware ('unauthenticated') is not retried by socket.io.
      if (s.active === false) scheduleReconnect();
    });
    s.on("subscription_revoked", (body?: { topic?: unknown }) => {
      const topic = typeof body?.topic === "string" ? body.topic : null;
      const e = topic ? entries.get(topic) : undefined;
      if (!e) return;
      clearRetry(e);
      e.state = "failed"; // the server already removed the membership; NOT retried on a timer, only on focus or the next subscriber
      e.broken = true;
      setStatus(e, "offline");
    });
    focusTarget?.addEventListener("focus", onFocus);
    return s;
  }

  function listen(event: string) {
    if (eventsListened.has(event) || !socket) return;
    eventsListened.add(event);
    socket.on(event, (payload: unknown) => {
      // The server adds `topic` to every payload; one without it is delivered to every topic listening to the event.
      const topic = typeof (payload as { topic?: unknown } | null)?.topic === "string" ? (payload as { topic: string }).topic : null;
      for (const [t, e] of [...entries]) {
        if (topic !== null && t !== topic) continue;
        for (const sub of [...e.subs]) if (sub.event === event) safely(() => sub.handler(payload));
      }
    });
  }

  function subscribe(topic: string, event: string, handler: (payload: any) => void, onResync?: () => void, opts: SubscribeOptions = {}): () => void {
    const s = ensureSocket();
    listen(event);
    let e = entries.get(topic);
    if (!e) {
      e = { subs: new Set(), state: "idle", broken: false, status: "connecting", retryTimer: null, retries: 0 };
      entries.set(topic, e);
    }
    const sub: Sub = { event, handler, onResync, onStatus: opts.onStatus };
    e.subs.add(sub);
    if (opts.onStatus) safely(() => opts.onStatus!(e!.status));
    if (e.state === "failed") {
      clearRetry(e);
      e.state = "idle"; // a new subscriber retries a failed join
    }
    suspended = false;
    if (reconnectTimer === null && !s.connected && s.active === false) s.connect();
    join(topic, e);
    const entry = e;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      entry.subs.delete(sub);
      if (entry.subs.size > 0 || entries.get(topic) !== entry) return;
      entries.delete(topic);
      clearRetry(entry);
      const was = entry.state;
      entry.state = "idle";
      if (socket?.connected && (was === "joined" || was === "pending")) socket.emit("unsubscribe", { topic });
    };
  }

  function close() {
    clearRefresh();
    if (reconnectTimer !== null) clearT(reconnectTimer);
    reconnectTimer = null;
    focusTarget?.removeEventListener("focus", onFocus);
    socket?.disconnect();
    socket = null;
    for (const e of entries.values()) clearRetry(e);
    entries.clear();
    eventsListened.clear();
    hasConnected = false;
  }

  return { subscribe, close, get socket() { return socket; } };
}

export type RealtimeClient = ReturnType<typeof createRealtime>;

let config: RealtimeConfig | null = null;
let client: RealtimeClient | null = null;

/** Supplies the platform URL and the token getter (lane B's `getAccessToken` drops in here). Creates no socket. */
export function configureRealtime(next: RealtimeConfig): void {
  config = next;
}

/** The page's realtime client; the socket itself is created on its first `subscribe`. */
export function getRealtime(): RealtimeClient {
  client ??= createRealtime(() => {
    if (!config) throw new Error("configureRealtime({ url, getAccessToken }) must run before realtime is used.");
    return config;
  });
  return client;
}

/** For tests: forget the singleton and its configuration. */
export function resetRealtime(): void {
  client?.close();
  client = null;
  config = null;
}
