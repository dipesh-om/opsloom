"use client";

import { RouteError } from "@wb/core/shell/route-error";

// Root error boundary: unexpected server/render errors show a retry instead of Next's bare default page.
export default function RootError(props: { error: Error & { digest?: string }; retry: () => void }) {
  return <RouteError {...props} />;
}
