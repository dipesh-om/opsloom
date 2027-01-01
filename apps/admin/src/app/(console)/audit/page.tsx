import type { Metadata } from "next";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { AuditTable } from "@/components/audit-table";
import { requirePlatform } from "@/lib/platform";

export const metadata: Metadata = { title: "Audit log" };

export default async function Page() {
  await requirePlatform();
  return (
    <>
      <PageHeader crumbs={[{ label: "Audit log" }]} />
      <AuditTable />
    </>
  );
}
