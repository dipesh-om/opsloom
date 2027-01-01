"use client";

// Resolving the executor for a renderer (spec §2.13.10): the `execute` prop, else the nearest <IntegrationProvider>
// (e.g. the builder preview logs calls), else an HTTP executor on the platform service's
// `POST /v1/integrations/execute`. The package stays app-agnostic: the executor is always injected or built from
// NEXT_PUBLIC_PLATFORM_URL and the browser's access token.
import * as React from "react";
import { getAccessToken } from "@wb/core/auth/access-token";
import type { ExecuteRequest } from "@wb/types";
import { createHttpExecutor, type ExecuteFn } from "./executor";

export { createHttpExecutor, type ExecuteCall, type ExecuteFn, type ClientExecuteResult, type HttpExecutorOptions } from "./executor";

/** The row a call is made for (logged with it when the form is for an existing row). */
export type RowRef = NonNullable<ExecuteRequest["row_ref"]>;

type Ctx = { execute?: ExecuteFn; rowRef?: RowRef | null };
const IntegrationContext = React.createContext<Ctx | null>(null);

/** Overrides the executor (and optionally the row calls are logged against) for every form below. */
export function IntegrationProvider({
  execute,
  rowRef,
  children,
}: {
  execute?: ExecuteFn;
  rowRef?: RowRef | null;
  children: React.ReactNode;
}) {
  const value = React.useMemo(() => ({ execute, rowRef }), [execute, rowRef]);
  return <IntegrationContext.Provider value={value}>{children}</IntegrationContext.Provider>;
}

/** The default executor: the platform service at NEXT_PUBLIC_PLATFORM_URL with the signed-in user's token. */
export function useIntegrationExecutor(): ExecuteFn {
  return React.useMemo<ExecuteFn>(() => {
    // NEXT_PUBLIC_* values are inlined at build time, so this must be a literal property access.
    const baseUrl = process.env.NEXT_PUBLIC_PLATFORM_URL;
    if (!baseUrl) {
      return async () => ({ call_id: null, ok: false, status: null, output: null, error: "The platform service isn't configured" });
    }
    return createHttpExecutor({ baseUrl, getAccessToken });
  }, []);
}

/**
 * The executor for a renderer: the explicit prop, else the nearest IntegrationProvider, else the default HTTP
 * executor. `rowRef` falls back the same way (prop → provider → null).
 */
export function useResolvedExecutor(explicit?: ExecuteFn, rowRef?: RowRef | null): { execute: ExecuteFn; rowRef: RowRef | null } {
  const ctx = React.useContext(IntegrationContext);
  const fallback = useIntegrationExecutor();
  return {
    execute: explicit ?? ctx?.execute ?? fallback,
    rowRef: rowRef !== undefined ? rowRef : (ctx?.rowRef ?? null),
  };
}
