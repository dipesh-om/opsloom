import type { Metadata } from "next";
import { Suspense } from "react";
import { RecordPage } from "@/components/record/record-page";

export const metadata: Metadata = { title: "Record" };

export default async function RecordRoute({ params }: PageProps<"/[ws]/t/[table]/r/[row]">) {
  const { table, row } = await params;
  return (
    <Suspense>
      <RecordPage tableId={table} rowId={row} />
    </Suspense>
  );
}
