import { PlatformHttpError } from "@wb/types";

// A workspace read that the platform answers with 429 (its per-workspace request budget is used up) is retried once
// after the Retry-After it sent; a second 429 reaches the layout, which shows a "busy, try again" page instead of the
// generic error page. Pure and free of `server-only`, so `node --test` can load it.

const MIN_WAIT_MS = 250;
const MAX_WAIT_MS = 3000;
const DEFAULT_WAIT_MS = 1000;

export const isBusyError = (e: unknown): e is PlatformHttpError => e instanceof PlatformHttpError && e.status === 429;

/** The wait before the one retry: the server's `retryAfterSeconds` (in `details`), kept between 250 ms and 3 s; 1 s when it sent none. */
export function busyDelayMs(e: PlatformHttpError): number {
  const s = (e.details as { retryAfterSeconds?: unknown } | undefined)?.retryAfterSeconds;
  if (typeof s !== "number" || !Number.isFinite(s)) return DEFAULT_WAIT_MS;
  return Math.min(MAX_WAIT_MS, Math.max(MIN_WAIT_MS, Math.round(s * 1000)));
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Runs `fn`; on a 429 waits and runs it once more. Any other error, and a second 429, is thrown as is. */
export async function withBusyRetry<T>(fn: () => Promise<T>, sleep: (ms: number) => Promise<void> = wait): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (!isBusyError(e)) throw e;
    await sleep(busyDelayMs(e));
    return fn();
  }
}
