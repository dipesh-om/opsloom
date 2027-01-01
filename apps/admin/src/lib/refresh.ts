export type PollEvent = "start" | "stop" | "none";

/** Visibility change to a timer action: poll only while the tab is visible. */
export function pollTransition(wasRunning: boolean, visible: boolean): PollEvent {
  if (visible && !wasRunning) return "start";
  if (!visible && wasRunning) return "stop";
  return "none";
}

export type Ticker = { stop(): void };

/**
 * Calls `tick` every `ms` while `isVisible()` is true. `onVisibility()` must be called when the tab's visibility
 * changes: hiding stops the timer, showing ticks once at once (the data is stale) and restarts it.
 */
export function createVisibleTicker(deps: {
  ms: number;
  tick: () => void;
  isVisible: () => boolean;
  setInterval: (fn: () => void, ms: number) => unknown;
  clearInterval: (h: unknown) => void;
}): Ticker & { onVisibility(): void } {
  let handle: unknown = null;
  const apply = (fireNow: boolean) => {
    const ev = pollTransition(handle !== null, deps.isVisible());
    if (ev === "start") {
      if (fireNow) deps.tick();
      handle = deps.setInterval(deps.tick, deps.ms);
    } else if (ev === "stop") {
      deps.clearInterval(handle);
      handle = null;
    }
  };
  apply(false);
  return {
    onVisibility: () => apply(true),
    stop() {
      if (handle !== null) deps.clearInterval(handle);
      handle = null;
    },
  };
}
