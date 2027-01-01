import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { ChevronLeftIcon } from "lucide-react";
import { SecuritySettings } from "@wb/core/auth/security-settings";
import { SessionsPanel } from "@wb/core/auth/sessions-panel";
import { getUser } from "@wb/core/server";

export const metadata: Metadata = { title: "Account security" };

// Per user, not per workspace: a standalone page (no workspace shell). The proxy already needs a session cookie; getUser() is authoritative.
export default async function AccountSecurityPage() {
  const user = await getUser();
  if (!user) redirect("/login?next=" + encodeURIComponent("/account/security"));
  return (
    <main id="main" tabIndex={-1} className="min-h-dvh bg-background outline-none">
      <div className="mx-auto w-full max-w-2xl px-4 pt-6">
        <Link href="/" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
          <ChevronLeftIcon className="size-4" />
          Back
        </Link>
      </div>
      <SecuritySettings appName="Opsloom" />
      <SessionsPanel />
    </main>
  );
}
