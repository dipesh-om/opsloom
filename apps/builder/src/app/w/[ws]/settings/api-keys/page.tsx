import type { Metadata } from "next";
import { ApiKeysPage } from "@/components/settings/api-keys-page";

export const metadata: Metadata = { title: "API keys" };

// The page gates itself on the owner/admin role (a NoAccess state); the server checks every request regardless.
export default function ApiKeysPageRoute() {
  return <ApiKeysPage />;
}
