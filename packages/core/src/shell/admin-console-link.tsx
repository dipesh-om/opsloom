"use client";

import { useQuery } from "@tanstack/react-query";
import { ShieldCheckIcon } from "lucide-react";
import type { PlatformMeDTO } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { getAccessToken } from "../auth/access-token";
import { adminOrigin } from "../urls";
import { adminConsoleVisible, loadPlatformMe, platformMeKey } from "./admin-console";

// (Track X) `GET /v1/platform/me` as the browser session; no platform role or any failure means no link. NEXT_PUBLIC_* values are inlined at build time: literal property access only.
function platformMe(): Promise<PlatformMeDTO | null> {
  return loadPlatformMe({ baseUrl: process.env.NEXT_PUBLIC_PLATFORM_URL, getAccessToken });
}

/** The href of the Admin console for a platform member, else null. Cached per user id. */
export function useAdminConsoleHref(userId: string): string | null {
  const me = useQuery({ queryKey: platformMeKey(userId), queryFn: platformMe, staleTime: 5 * 60_000, retry: false });
  const href = adminOrigin();
  return adminConsoleVisible(me.data, href) ? href : null;
}

/** The workspace pickers' header link: shown for platform members only, which matters most for a user with no workspace. */
export function PickerAdminConsoleLink({ userId }: { userId: string }) {
  const href = useAdminConsoleHref(userId);
  if (!href) return null;
  return (
    <Button asChild variant="ghost" size="sm">
      <a href={href} data-testid="admin-console-link">
        <ShieldCheckIcon />
        Admin console
      </a>
    </Button>
  );
}
