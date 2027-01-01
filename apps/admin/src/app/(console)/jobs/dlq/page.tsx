import type { Metadata } from "next";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { DlqTable } from "@/components/dlq-table";
import { requirePlatform } from "@/lib/platform";
import { sectionTitleClass } from "@wb/ui/lib/typography";
import { cn } from "@wb/ui/lib/utils";

export const metadata: Metadata = { title: "Dead letters" };

export default async function Page() {
  const me = await requirePlatform();
  return (
    <>
      <PageHeader crumbs={[{ label: "Jobs", href: "/jobs" }, { label: "Dead letters" }]} />
      <div className="grid gap-6 p-3 sm:p-4">
        {(["wb_dlq", "inflow_dlq"] as const).map((q) => (
          <section key={q} aria-label={q} className="grid gap-2">
            <h2 className={cn(sectionTitleClass, "font-mono")}>{q}</h2>
            <DlqTable me={me} queue={q} />
          </section>
        ))}
      </div>
    </>
  );
}
