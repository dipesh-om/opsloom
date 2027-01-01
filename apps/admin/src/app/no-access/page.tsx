import type { Metadata } from "next";
import { ShieldAlertIcon } from "lucide-react";
import { Button } from "@wb/ui/components/button";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { requireUser } from "@wb/core/server/workspace";
import { opsUrl } from "@wb/core/urls";
import { loadPlatformMe } from "@/lib/platform";
import { redirect } from "next/navigation";

export const metadata: Metadata = { title: "No access" };

// Sits outside the (console) gate, so it never redirects to itself. Someone who does hold a platform role and lands
// here by hand is sent on to the console.
export default async function NoAccessPage() {
  const { user } = await requireUser();
  const me = await loadPlatformMe();
  if (me.role && me.permissions.includes("view_platform")) redirect("/");
  return (
    <main className="mx-auto flex min-h-dvh max-w-md flex-col justify-center gap-4 p-6">
      <EmptyState
        icon={<ShieldAlertIcon />}
        title="No access to the platform console"
        description={`${user.email ?? "This account"} is not a platform member. Ask a platform owner to add you.`}
      />
      <div className="flex justify-center gap-2">
        <Button asChild variant="outline">
          <a href={opsUrl("/")}>Go to Opsloom</a>
        </Button>
        <form action="/auth/signout" method="post">
          <Button type="submit" variant="outline">Sign out</Button>
        </form>
      </div>
    </main>
  );
}
