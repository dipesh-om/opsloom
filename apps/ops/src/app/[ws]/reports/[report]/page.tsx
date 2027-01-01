import type { Metadata } from "next";
import { Suspense } from "react";
import { ReportPage } from "@/components/reports/report-page";

export const metadata: Metadata = { title: "Report" };

export default async function ReportRoute({ params }: PageProps<"/[ws]/reports/[report]">) {
  const { report } = await params;
  return (
    <Suspense>
      <ReportPage reportId={report} />
    </Suspense>
  );
}
