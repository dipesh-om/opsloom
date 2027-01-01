import type { Metadata } from "next";
import { Suspense } from "react";
import { TablePage } from "@/components/table/table-page";

export const metadata: Metadata = { title: "Table" };

export default async function TableRoute({ params }: PageProps<"/[ws]/t/[table]">) {
  const { table } = await params;
  return (
    <Suspense>
      <TablePage tableId={table} />
    </Suspense>
  );
}
