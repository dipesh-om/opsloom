"use client";

import * as React from "react";
import { QueryClient, QueryClientProvider, isServer } from "@tanstack/react-query";

// Devtools are opt-in (NEXT_PUBLIC_QUERY_DEVTOOLS=true in .env.local, development only): the floating
// button otherwise sits on top of page content.
const SHOW_DEVTOOLS = process.env.NODE_ENV !== "production" && process.env.NEXT_PUBLIC_QUERY_DEVTOOLS === "true";

const ReactQueryDevtools =
  !SHOW_DEVTOOLS
    ? () => null
    : React.lazy(() =>
        import("@tanstack/react-query-devtools").then((m) => ({ default: m.ReactQueryDevtools })),
      );

export function makeQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 30_000,
        refetchOnWindowFocus: true,
        retry: (failureCount, error) => {
          // Engine errors (PTxxx) and missing RPCs won't fix themselves on retry.
          const code = (error as { code?: string } | null)?.code ?? "";
          if (code.startsWith("PT") || code.startsWith("PGRST") || code === "42501") return false;
          return failureCount < 2;
        },
      },
    },
  });
}

let browserQueryClient: QueryClient | undefined;

/** One client per server render; one shared client in the browser (survives navigations). */
export function getQueryClient() {
  if (isServer) return makeQueryClient();
  browserQueryClient ??= makeQueryClient();
  return browserQueryClient;
}

/** TanStack Query provider (staleTime 30 s, refetch on focus) + opt-in devtools in development. */
export function QueryProvider({ children }: { children: React.ReactNode }) {
  const client = getQueryClient();
  return (
    <QueryClientProvider client={client}>
      {children}
      {SHOW_DEVTOOLS && (
        <React.Suspense fallback={null}>
          <ReactQueryDevtools initialIsOpen={false} buttonPosition="bottom-left" />
        </React.Suspense>
      )}
    </QueryClientProvider>
  );
}
