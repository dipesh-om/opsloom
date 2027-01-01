"use client";

// The full-page state when the platform refused the workspace reads twice with 429 (the workspace's request budget is
// used up for a moment): says so and offers a retry, in place of the generic "Something went wrong".
import * as React from "react";
import { useRouter } from "next/navigation";
import { GaugeIcon } from "lucide-react";
import { Button } from "@wb/ui/components/button";
import { EmptyState } from "@wb/ui/blocks/empty-state";

export function WorkspaceBusyPage() {
  const router = useRouter();
  const [pending, startTransition] = React.useTransition();
  return (
    <div role="status" className="flex min-h-[60vh] items-center justify-center" data-testid="workspace-busy">
      <EmptyState
        icon={<GaugeIcon />}
        title="The workspace is busy"
        description="Too many requests are running at once. Wait a few seconds and try again; nothing you did is lost."
        action={
          <Button size="sm" disabled={pending} onClick={() => startTransition(() => router.refresh())}>
            {pending ? "Trying…" : "Try again"}
          </Button>
        }
      />
    </div>
  );
}
