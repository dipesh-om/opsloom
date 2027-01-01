import "server-only";
import { cookies } from "next/headers";

/** Must match SIDEBAR_COOKIE_NAME in @wb/ui/components/sidebar (written client-side on toggle). */
const SIDEBAR_COOKIE_NAME = "sidebar_state";

/** Whether the sidebar starts open (default true), from the cookie the Sidebar writes when toggled. */
export async function readSidebarOpen(): Promise<boolean> {
  const store = await cookies();
  return store.get(SIDEBAR_COOKIE_NAME)?.value !== "false";
}
