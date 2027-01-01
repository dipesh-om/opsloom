import { Suspense } from "react";
import type { Metadata } from "next";
import { RolesPage } from "@/components/settings/roles-page";

export const metadata: Metadata = { title: "Roles" };

// The page gates itself on its permission (a NoAccess state); the server checks every request regardless.
// It reads `?permission=` (the Inflow screen links here), so it sits in a Suspense boundary.
export default function RolesPageRoute() {
  return (
    <Suspense fallback={<p className="p-4 text-sm text-muted-foreground">Loading roles…</p>}>
      <RolesPage />
    </Suspense>
  );
}
