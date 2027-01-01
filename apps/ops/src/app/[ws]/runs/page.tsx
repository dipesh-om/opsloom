import type { Metadata } from "next";
import { Suspense } from "react";
import { RecentRuns } from "@/components/runs/recent-runs";

export const metadata: Metadata = { title: "Recent runs" };

export default function Page() {
  return <Suspense>
      <RecentRuns />
    </Suspense>;
}
