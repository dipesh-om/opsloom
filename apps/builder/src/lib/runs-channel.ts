// The realtime side of the runs, events and jobs screens: ONE private channel per workspace (`ws:<id>:runs`, events
// `run_changed` and `job_changed`), shared by every screen that is open and removed when the last one goes.
//
// The manager itself is generic over the topic and its events (`createChannels`): `createRunsChannels` is the runs topic,
// and lib/inflow-channel.ts is `ws:<id>:inflow` (event `inflow_run_changed`) on the same code.
//
// - React strict mode and route changes unmount and remount screens within a tick: the last release only schedules the
//   teardown (`teardownDelayMs`), and an acquire before it fires cancels it, so the same channel keeps serving and no
//   second channel joins the same topic.
// - Every (re)join reports `onSubscribed`, so a screen refetches after a reconnect and never keeps data from a gap.
// - Gap (02 §11 realtime): the topic policy admits ANY active member of the workspace, so a member without monitor_runs can
//   join `ws:<id>:runs` and see run and job ids (payloads are ids only; the reads behind them are still access-checked).
// - The channel is private: the token is the session's (`realtime.setAuth()`); the server's policy admits active members.
import type { QueryKey } from "@tanstack/react-query";
import { realtimeTopics } from "@wb/types";
import { qk } from "./query-keys.ts";

export type ChannelLike = {
  on(type: "broadcast", filter: { event: string }, cb: (message: { payload: unknown }) => void): ChannelLike;
  subscribe(cb: (status: string) => void): ChannelLike;
};
export type ClientLike = {
  channel(topic: string, opts: { config: { private: boolean } }): ChannelLike;
  removeChannel(channel: ChannelLike): unknown;
  realtime?: { setAuth(): unknown };
};

/** The part of `@wb/core/realtime/socket`'s client the adapter below uses (structural, so tests need no socket). */
export type RealtimeLike = {
  subscribe(
    topic: string,
    event: string,
    handler: (payload: unknown) => void,
    onResync?: () => void,
    opts?: { onStatus?: (status: "connecting" | "live" | "offline") => void },
  ): () => void;
};

/**
 * socket.io transport: a thin adapter that gives `createChannels` the
 * `ClientLike` it already speaks. A channel's `subscribe` joins the topic through the socket client (ref counted per
 * topic there) and reports SUBSCRIBED on every join (so a screen refetches after a gap) and CHANNEL_ERROR when it is lost.
 */
export function createSocketClient(realtime: RealtimeLike): ClientLike {
  type Chan = ChannelLike & { release?: () => void };
  return {
    channel(topic) {
      const events: { event: string; cb: (m: { payload: unknown }) => void }[] = [];
      const channel: Chan = {
        on(_type, filter, cb) {
          events.push({ event: filter.event, cb });
          return channel;
        },
        subscribe(cb) {
          const offs = events.map(({ event, cb: onMsg }, i) =>
            realtime.subscribe(
              topic,
              event,
              (payload) => onMsg({ payload }),
              undefined,
              // one status stream per channel: the first event carries it
              i === 0 ? { onStatus: (s) => { if (s === "live") cb("SUBSCRIBED"); else if (s === "offline") cb("CHANNEL_ERROR"); } } : undefined,
            ),
          );
          channel.release = () => offs.forEach((off) => off());
          return channel;
        },
      };
      return channel;
    },
    removeChannel(channel) {
      (channel as Chan).release?.();
    },
  };
}

export type RunsEventName = "run_changed" | "job_changed";
/** The id-only payloads of every channel here (`run_id` for runs and Inflow runs, `job_id` for jobs), plus the commit position. */
export type RunsPayload = { run_id?: string; job_id?: string; lsn?: string | null };
type RunsEvent<E extends string = RunsEventName> = { event: E; payload: RunsPayload };
export type LiveStatus = "connecting" | "live" | "offline";
export type RunsListener<E extends string = RunsEventName> = {
  onEvent(e: RunsEvent<E>): void;
  /** The channel joined (or rejoined): refetch what the screen shows. */
  onSubscribed(): void;
  onStatus?(s: LiveStatus): void;
};

export type ChannelsOptions = {
  teardownDelayMs?: number;
  /** Runs `fn` after `ms`; returns the cancel function. Injectable for tests. */
  schedule?: (fn: () => void, ms: number) => () => void;
};

type Entry<E extends string> = {
  channel: ChannelLike | null;
  /** An authorise-then-join is in flight; a second one must not start. */
  joining: boolean;
  listeners: Set<RunsListener<E>>;
  status: LiveStatus;
  cancelTeardown: (() => void) | null;
  closed: boolean;
};

const defaultSchedule = (fn: () => void, ms: number) => {
  const t = setTimeout(fn, ms);
  return () => clearTimeout(t);
};

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function safely(fn: () => void) {
  try {
    fn();
  } catch {
    /* one screen's failure must not stop the others */
  }
}

/** Which topic a manager joins and which broadcast events it forwards. The topic is built from the workspace id only. */
export type ChannelSpec<E extends string> = { topic: (ws: string) => string; events: readonly E[] };

export function createChannels<E extends string>(client: ClientLike, spec: ChannelSpec<E>, opts: ChannelsOptions = {}) {
  type Listener = RunsListener<E>;
  const delay = opts.teardownDelayMs ?? 250;
  const schedule = opts.schedule ?? defaultSchedule;
  const entries = new Map<string, Entry<E>>();

  function setStatus(e: Entry<E>, s: LiveStatus) {
    e.status = s;
    for (const l of [...e.listeners]) safely(() => l.onStatus?.(s));
  }

  function join(ws: string, e: Entry<E>) {
    if (e.joining || e.channel || e.closed) return;
    e.joining = true;
    // Authorise first: a channel joined before the session token reached the realtime socket is refused.
    Promise.resolve()
      .then(() => client.realtime?.setAuth())
      .catch(() => undefined)
      .then(() => {
        e.joining = false;
        // Nobody is listening any more: give up (a screen that returns inside the grace window joins again, see acquire).
        if (e.closed || e.listeners.size === 0 || e.channel) return;
        const deliver = (event: E) => (m: { payload: unknown }) => {
          if (!isObject(m.payload)) return;
          const payload = m.payload as RunsPayload;
          for (const l of [...e.listeners]) safely(() => l.onEvent({ event, payload }));
        };
        let channel = client.channel(spec.topic(ws), { config: { private: true } });
        for (const event of spec.events) channel = channel.on("broadcast", { event }, deliver(event));
        e.channel = channel;
        channel.subscribe((status) => {
          if (e.closed) return;
          if (status === "SUBSCRIBED") {
            setStatus(e, "live");
            for (const l of [...e.listeners]) safely(() => l.onSubscribed());
          } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
            setStatus(e, "offline");
          }
        });
      });
  }

  function teardown(ws: string, e: Entry<E>) {
    if (e.listeners.size > 0 || e.closed) return;
    e.closed = true;
    entries.delete(ws);
    if (e.channel) void Promise.resolve(client.removeChannel(e.channel)).catch(() => undefined);
  }

  return {
    /** Starts listening; returns the (idempotent) release function. */
    acquire(ws: string, listener: Listener): () => void {
      let e = entries.get(ws);
      if (!e) {
        e = { channel: null, joining: false, listeners: new Set(), status: "connecting", cancelTeardown: null, closed: false };
        entries.set(ws, e);
        e.listeners.add(listener);
        safely(() => listener.onStatus?.("connecting"));
        join(ws, e);
      } else {
        e.cancelTeardown?.();
        e.cancelTeardown = null;
        e.listeners.add(listener);
        if (e.status !== "connecting") safely(() => listener.onStatus?.(e!.status));
        else safely(() => listener.onStatus?.("connecting"));
        join(ws, e);
      }
      const entry = e;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        entry.listeners.delete(listener);
        if (entry.listeners.size === 0) {
          entry.cancelTeardown?.();
          entry.cancelTeardown = schedule(() => teardown(ws, entry), delay);
        }
      };
    },
  };
}

/** The runs, events and jobs screens' channel: `ws:<id>:runs`, `run_changed` and `job_changed`. */
export function createRunsChannels(client: ClientLike, opts: ChannelsOptions = {}) {
  return createChannels<RunsEventName>(client, { topic: realtimeTopics.runs, events: ["run_changed", "job_changed"] }, opts);
}

/** The query keys a realtime event makes stale. */
export function runsEventKeys(event: RunsEventName | "resubscribed", ws: string, payload: RunsPayload): QueryKey[] {
  if (event === "job_changed") return [qk.jobsAll(ws), qk.runDetails()];
  return [qk.runsAll(ws), payload.run_id ? qk.run(payload.run_id) : qk.runDetails(), qk.eventsAll(ws), qk.jobsAll(ws)];
}
