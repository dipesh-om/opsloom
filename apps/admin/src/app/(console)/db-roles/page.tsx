import type { Metadata } from "next";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { DbRolesTable } from "@/components/db-roles-table";
import { requirePlatform } from "@/lib/platform";

export const metadata: Metadata = { title: "Database roles" };

export default async function Page() {
  const me = await requirePlatform();
  return (
    <>
      <PageHeader crumbs={[{ label: "Database roles" }]} />
      <DbRolesTable me={me} />
    </>
  );
}
