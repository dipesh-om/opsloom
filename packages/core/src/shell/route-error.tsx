"use client";

// Shared error boundary body for both apps' app/error.tsx: an unexpected server/render error shows a
// retry instead of Next's bare default page. Expected failures (RPC errors) are still handled in place.
import * as React from "react";
import Link from "next/link";
import { AlertTriangleIcon } from "lucide-react";
import { Button } from "@wb/ui/components/button";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { WorkspaceSuspendedPage } from "./workspace-suspended";

/** The platform error code of a client-side thrown error (a Server Component error is redacted by Next in production, so it has none). */
function errorCode(e: unknown): string | null {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : null;
}

export function RouteError({ error, retry }: { error: Error & { digest?: string }; retry: () => void }) {
  React.useEffect(() => {
    console.error(error);
  }, [error]);
  const code = errorCode(error);
  if (code === "workspace_suspended") return <WorkspaceSuspendedPage />;
  if (code === "break_glass_expired")
    return (
      <div className="flex min-h-[60vh] items-center justify-center">
        <EmptyState
          icon={<AlertTriangleIcon />}
          title="Your break-glass access has ended"
          description="The grant expired or the workspace revoked it. Request a new grant from the admin console."
          action={
            <Button size="sm" variant="outline" asChild>
              <Link href="/">Home</Link>
            </Button>
          }
        />
      </div>
    );
  return (
    <div className="flex min-h-[60vh] items-center justify-center">
      <EmptyState
        icon={<AlertTriangleIcon />}
        title="Something went wrong"
        description={error.digest ? `The page couldn't load (ref ${error.digest}). Try again.` : "The page couldn't load. Try again."}
        action={
          <>
            <Button size="sm" onClick={() => retry()}>
              Try again
            </Button>
            <Button size="sm" variant="outline" asChild>
              <Link href="/">Home</Link>
            </Button>
          </>
        }
      />
    </div>
  );
}
