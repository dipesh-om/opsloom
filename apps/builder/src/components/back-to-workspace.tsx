"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { Button } from "@wb/ui/components/button";

/** A link to the workspace home for pages with no `params` of their own (not-found). */
export function BackToWorkspace() {
  const { ws } = useParams<{ ws: string }>();
  return (
    <Button asChild size="sm" variant="outline">
      <Link href={`/w/${ws}`}>Back to workspace</Link>
    </Button>
  );
}
