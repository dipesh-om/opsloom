"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Button } from "@wb/ui/components/button";
import { workspaceToOffer } from "@/lib/not-found-links";

/** The way back from the not-found page: "My tasks" only for a workspace the person belongs to, and the workspace picker. */
export function NotFoundActions({ mine }: { mine: ReadonlyArray<{ id: string; slug: string | null }> }) {
  const ws = workspaceToOffer(usePathname(), mine);
  return (
    <div className="mt-2 flex items-center gap-2">
      {ws && (
        <Button asChild>
          <Link href={`/${ws}/tasks`}>My tasks</Link>
        </Button>
      )}
      <Button asChild variant="outline">
        <Link href="/">Workspaces</Link>
      </Button>
    </div>
  );
}
