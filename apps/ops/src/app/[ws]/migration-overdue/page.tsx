import type { Metadata } from "next";
import { Suspense } from "react";
import { OverdueList } from "@/components/migration/overdue-list";

export const metadata: Metadata = { title: "Overdue at migration" };

export default function Page() {
  return (
    <Suspense>
      <OverdueList />
    </Suspense>
  );
}
