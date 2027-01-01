"use client";

import * as React from "react";
import { PENDING_MAX_AGE_MS, pendingStore } from "@wb/forms";

/**
 * Keeps the device copies of unsaved photos private (mounted once in the workspace layout): when the app opens it drops
 * every other user's photos (a different user signed in on the same browser; this user's photos of other workspaces stay) and anything
 * older than a week, and signing out clears all of it before the request goes out.
 */
export function PendingPhotosGuard({ userId }: { userId: string }) {
  React.useEffect(() => {
    const store = pendingStore();
    if (!store) return;
    void store.purgeOtherUsers(userId).then(() => store.prune(PENDING_MAX_AGE_MS)).catch(() => undefined);
    const onSubmit = (e: SubmitEvent) => {
      const form = e.target;
      if (!(form instanceof HTMLFormElement) || !form.getAttribute("action")?.endsWith("/auth/signout")) return;
      e.preventDefault(); // wait for the purge, then sign out for real
      const go = () => form.submit();
      store.clear().then(go, go);
    };
    document.addEventListener("submit", onSubmit, true);
    return () => document.removeEventListener("submit", onSubmit, true);
  }, [userId]);
  return null;
}
