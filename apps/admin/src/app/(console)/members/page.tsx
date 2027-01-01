import type { Metadata } from "next";
import { z } from "zod";
import { PlatformMemberDTOSchema } from "@wb/types";
import { platformServer } from "@wb/core/platform/server";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { MembersTable } from "@/components/members-table";
import { requirePlatform } from "@/lib/platform";

export const metadata: Metadata = { title: "Members" };

export default async function Page() {
  const me = await requirePlatform();
  const client = await platformServer({ client: "admin" });
  const members = z.array(PlatformMemberDTOSchema).parse(await client.get<unknown>("/v1/platform/members"));
  return (
    <>
      <PageHeader crumbs={[{ label: "Members" }]} />
      <MembersTable me={me} members={members} />
    </>
  );
}
