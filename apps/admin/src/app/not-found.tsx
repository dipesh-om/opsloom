import type { Metadata } from "next";
import Link from "next/link";
import { CompassIcon } from "lucide-react";
import { Button } from "@wb/ui/components/button";

export const metadata: Metadata = { title: "Page not found" };

// An unknown path (a stale bookmark, a mistyped address) says so and offers a way back. Without this file Next serves its built-in 404, whose
// inline styles follow only the OS colour scheme: white with dark mode saved on a light OS. This one is painted with the shared tokens.
export default function NotFound() {
  return (
    <main className="flex min-h-svh flex-col items-center justify-center gap-2 bg-background px-6 text-center text-foreground">
      <div className="mb-1 flex size-10 items-center justify-center rounded-lg border bg-muted/50 text-muted-foreground [&_svg]:size-5">
        <CompassIcon aria-hidden />
      </div>
      <h1 className="text-sm font-medium">Page not found</h1>
      <p className="max-w-sm text-sm text-muted-foreground">This page could not be found. Check the address, or go back to the console.</p>
      <div className="mt-2">
        <Button asChild>
          <Link href="/">Overview</Link>
        </Button>
      </div>
    </main>
  );
}
