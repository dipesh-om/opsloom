import type { Metadata } from "next";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { GrantsTable } from "@/components/grants-table";
import { requirePlatform } from "@/lib/platform";

export const metadata: Metadata = { title: "Access grants" };

export default async function Page() {
  const me = await requirePlatform();
  return (
    <>
      <PageHeader crumbs={[{ label: "Access grants" }]} />
      <GrantsTable me={me} />
    </>
  );
}
