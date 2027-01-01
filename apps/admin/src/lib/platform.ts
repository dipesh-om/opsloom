import "server-only";
import { cache } from "react";
import { redirect } from "next/navigation";
import { PlatformMeDTOSchema, type PlatformMeDTO } from "@wb/types";
import { platformServer } from "@wb/core/platform/server";

/** `GET /v1/platform/me` for the signed-in user (one call per request), schema-checked. `role: null` = not staff. */
export const loadPlatformMe = cache(async (): Promise<PlatformMeDTO> => {
  const client = await platformServer({ client: "admin" });
  return PlatformMeDTOSchema.parse(await client.get<unknown>("/v1/platform/me"));
});

export type PlatformStaff = PlatformMeDTO & { role: NonNullable<PlatformMeDTO["role"]> };

/**
 * The console gate as a function. The (console) layout calls it, and every console page that reads data on the server
 * must call it too (a layout is not re-run on client navigation or on a crafted RSC request). Fails closed: a missing
 * role or `view_platform` goes to /no-access; an API error throws to the error page.
 */
export async function requirePlatform(): Promise<PlatformStaff> {
  const me = await loadPlatformMe();
  if (!me.role || !me.permissions.includes("view_platform")) redirect("/no-access");
  return me as PlatformStaff;
}
