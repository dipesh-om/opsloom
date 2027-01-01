import type { Metadata } from "next";
import { BrandingPage } from "@/components/settings/branding-page";

export const metadata: Metadata = { title: "Branding" };

// The page gates itself on manage_workspace (a NoAccess state); the server checks every request regardless.
export default function BrandingPageRoute() {
  return <BrandingPage />;
}
