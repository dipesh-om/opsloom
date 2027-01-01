import type { Metadata } from "next";
import { PlatformMetricsDTOSchema, SystemHealthDTOSchema } from "@wb/types";
import { platformServer } from "@wb/core/platform/server";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { HealthPanel } from "@/components/health-panel";
import { requirePlatform } from "@/lib/platform";

export const metadata: Metadata = { title: "System" };

export default async function Page() {
  await requirePlatform();
  const client = await platformServer({ client: "admin" });
  const [health, metrics] = await Promise.all([
    client.get<unknown>("/v1/platform/system/health").then((r) => SystemHealthDTOSchema.parse(r)),
    client.get<unknown>("/v1/platform/system/metrics").then((r) => PlatformMetricsDTOSchema.parse(r)),
  ]);
  return (
    <>
      <PageHeader crumbs={[{ label: "System" }]} />
      <HealthPanel initialHealth={health} initialMetrics={metrics} />
    </>
  );
}
