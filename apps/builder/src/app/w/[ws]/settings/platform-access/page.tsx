import type { Metadata } from "next";
import { PlatformAccessPage } from "@/components/settings/platform-access-page";

export const metadata: Metadata = { title: "Platform access" };

export default function PlatformAccessRoute() {
  return <PlatformAccessPage />;
}
