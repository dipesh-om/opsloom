import type { Metadata } from "next";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { OutboxTable } from "@/components/outbox-table";
import { requirePlatform } from "@/lib/platform";

export const metadata: Metadata = { title: "Outbox" };

export default async function Page() {
  await requirePlatform();
  return (
    <>
      <PageHeader crumbs={[{ label: "Jobs", href: "/jobs" }, { label: "Outbox" }]} />
      <OutboxTable />
    </>
  );
}
