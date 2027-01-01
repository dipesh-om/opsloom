// The integrations executor as the form runtime sees it (no React, so it runs under `node --test`). FormRenderer
// calls an injected `execute(ExecuteRequest)`; the default posts it to the platform service's
// `POST /v1/integrations/execute` (spec §2.13.10, §2.14) with the user's bearer token.
import { PlatformHttpError, createPlatformClient } from "@wb/core/platform/client";
import type { ExecuteRequest, ExecuteResult } from "@wb/types";

/** What the renderer sends: the frozen ExecuteRequest (`workspace_id`, `operation`, `inputs`, `row_ref?`, `context?`). */
export type ExecuteCall = ExecuteRequest;

/**
 * Browser-local view of the frozen wire `ExecuteResult` (@wb/types; unchanged): `call_id` is null when the service
 * logged nothing (rate limited, rejected inputs, network error: the executor turns those into `ok: false`), and
 * `duration_ms` is the round trip measured by the client.
 */
export type ClientExecuteResult = Omit<ExecuteResult, "call_id"> & { call_id: string | null; duration_ms?: number };

/** Never throws: failures come back as `ok: false` with a readable `error`. */
export type ExecuteFn = (call: ExecuteCall) => Promise<ClientExecuteResult>;

export type HttpExecutorOptions = {
  /** The platform service origin (NEXT_PUBLIC_PLATFORM_URL). */
  baseUrl: string;
  /** The signed-in user's access token, or null. */
  getAccessToken: () => Promise<string | null>;
};

const clock = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

function failureMessage(err: unknown): string {
  if (err instanceof PlatformHttpError) {
    if (err.message && !err.message.startsWith("Platform request failed")) return err.message;
    if (err.status === 401) return "Sign in again to continue";
    if (err.status === 429) return "Too many calls. Wait a minute and try again";
    return `The service returned ${err.status}`;
  }
  return "Network error. Check your connection";
}

/** An executor that POSTs ExecuteRequest to `${baseUrl}/v1/integrations/execute` as JSON with `Bearer <token>`. */
export function createHttpExecutor(opts: HttpExecutorOptions): ExecuteFn {
  const client = createPlatformClient({
    baseUrl: opts.baseUrl,
    getAccessToken: opts.getAccessToken,
    // One Request object per call (read at call time, so a replaced global fetch is honoured).
    fetch: (input, init) => globalThis.fetch(new Request(input, init)),
  });
  return async (call) => {
    const started = clock();
    const elapsed = () => Math.round(clock() - started);
    try {
      const res = await client.post<Partial<ExecuteResult>>("/v1/integrations/execute", call);
      const ok = res?.ok === true;
      return {
        call_id: typeof res?.call_id === "string" ? res.call_id : null,
        ok,
        status: res?.status ?? null,
        output: res?.output ?? null,
        error: res?.error ?? (ok ? null : "The call failed"),
        raw: res?.raw,
        duration_ms: elapsed(),
      };
    } catch (err) {
      return { call_id: null, ok: false, status: null, output: null, error: failureMessage(err), duration_ms: elapsed() };
    }
  };
}
