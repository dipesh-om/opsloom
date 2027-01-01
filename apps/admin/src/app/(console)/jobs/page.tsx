import type { Metadata } from "next";
import Link from "next/link";
import { z } from "zod";
import { QueueStatsDTOSchema } from "@wb/types";
import { platformServer } from "@wb/core/platform/server";
import { Button } from "@wb/ui/components/button";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { JobsTable } from "@/components/jobs-table";
import { QueueTable } from "@/components/queue-table";
import { requirePlatform } from "@/lib/platform";
import { sectionTitleClass } from "@wb/ui/lib/typography";

export const metadata: Metadata = { title: "Jobs" };

export default async function Page() {
  const me = await requirePlatform();
  const client = await platformServer({ client: "admin" });
  const queues = z.array(QueueStatsDTOSchema).parse(await client.get<unknown>("/v1/platform/queues"));
  return (
    <>
      <PageHeader
        crumbs={[{ label: "Jobs" }]}
        actions={
          <div className="flex gap-2">
            <Button asChild variant="outline" size="sm">
              <Link href="/jobs/outbox">Outbox</Link>
            </Button>
            <Button asChild variant="outline" size="sm">
              <Link href="/jobs/dlq">Dead letters</Link>
            </Button>
          </div>
        }
      />
      <div className="grid gap-6 p-3 sm:p-4">
        <QueueTable queues={queues} />
        <section aria-label="Jobs" className="grid gap-2">
          <h2 className={sectionTitleClass}>Jobs across workspaces</h2>
          <JobsTable me={me} />
        </section>
      </div>
    </>
  );
}
