import type { Metadata } from "next";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { LimitsView } from "@/components/limits-view";
import { requirePlatform } from "@/lib/platform";

export const metadata: Metadata = { title: "Limits" };

export default async function Page() {
  await requirePlatform();
  return (
    <>
      <PageHeader crumbs={[{ label: "Limits" }]} />
      <LimitsView />
    </>
  );
}
