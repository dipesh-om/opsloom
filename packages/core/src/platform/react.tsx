"use client";

// @wb/core/platform/react: hands one ready PlatformClient to client components (02-interfaces.md §11.2). The app
// builds the client (base URL, token source, client kind) and passes it in; hooks read it with `usePlatform()`.
import * as React from "react";
import type { PlatformClient } from "./client.ts";

const PlatformContext = React.createContext<PlatformClient | null>(null);

export function PlatformProvider({ client, children }: { client: PlatformClient; children: React.ReactNode }) {
  return <PlatformContext.Provider value={client}>{children}</PlatformContext.Provider>;
}

/** The platform client of the nearest `PlatformProvider`; throws when there is none. */
export function usePlatform(): PlatformClient {
  const client = React.useContext(PlatformContext);
  if (!client) throw new Error("usePlatform() must be used inside <PlatformProvider>.");
  return client;
}
