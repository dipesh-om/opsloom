import type { Metadata } from "next";
import { AttributesPage } from "@/components/settings/attributes-page";

export const metadata: Metadata = { title: "Attributes" };

export default function AttributesPageRoute() {
  return <AttributesPage />;
}
