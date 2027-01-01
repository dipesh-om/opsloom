import type { Metadata } from "next";
import { AccessOverviewPage } from "@/components/settings/access-overview-page";

export const metadata: Metadata = { title: "Access overview" };

// The page gates itself on manage_access (a NoAccess state); the server checks every grants read regardless.
export default function AccessOverviewRoute() {
  return <AccessOverviewPage />;
}
