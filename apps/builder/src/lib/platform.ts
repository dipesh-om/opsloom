"use client";

// The platform client comes from core's `PlatformProvider` (`BuilderPlatformProvider` in the root layout); this keeps the
// builder's `@/lib/platform` import path, plus the caller's MeDTO.
import type { MeDTO } from "@wb/types";
import { useWorkspace } from "./workspace";

export { usePlatform } from "@wb/core/platform/react";

/** The caller's membership in the current workspace (`GET /v1/workspaces/:ws/me`, loaded by the layout). */
export function useMe(): MeDTO {
  return useWorkspace().me;
}
