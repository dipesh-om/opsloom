import type { Metadata } from "next";
import { AccessGrantDTOSchema, PageSchema, QueueStatsDTOSchema, SystemHealthDTOSchema } from "@wb/types";
import { platformServer } from "@wb/core/platform/server";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { z } from "zod";
import { OverviewTiles } from "@/components/overview-tiles";
import { requirePlatform } from "@/lib/platform";

export const metadata: Metadata = { title: "Overview" };

export default async function Page() {
  await requirePlatform();
  const client = await platformServer({ client: "admin" });
  const [health, queues, grants] = await Promise.all([
    client.get<unknown>("/v1/platform/system/health").then((r) => SystemHealthDTOSchema.parse(r)),
    client.get<unknown>("/v1/platform/queues").then((r) => z.array(QueueStatsDTOSchema).parse(r)),
    client.get<unknown>("/v1/platform/access-grants", { state: "active", limit: 200 }).then((r) => PageSchema(AccessGrantDTOSchema).parse(r)),
  ]);
  return (
    <>
      <PageHeader crumbs={[{ label: "Overview" }]} />
      <OverviewTiles health={health} queues={queues} activeGrants={grants.items.length} />
    </>
  );
}
