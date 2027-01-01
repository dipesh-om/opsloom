import type { Metadata } from "next";
import { RunView } from "@/components/runs/run-view";

export const metadata: Metadata = { title: "Run" };

export default async function Page({ params }: PageProps<"/[ws]/runs/[run]">) {
  const { run } = await params;
  return <RunView runId={run} />;
}
