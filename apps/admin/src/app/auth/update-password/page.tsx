import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { UpdatePasswordForm } from "@wb/core/auth/update-password-form";
import { getUser } from "@wb/core/server";

export const metadata: Metadata = { title: "New password" };

const INVALID_LINK = "/login?view=reset&error=" + encodeURIComponent("That reset link is invalid or has expired. Request a new one.");

// A reset link lands here as ?token=<token> (Better Auth appends it; a bad link arrives as ?error=INVALID_TOKEN).
// Without a token the page is for a signed-in user changing their password; with neither it is a dead link.
export default async function UpdatePasswordPage({ searchParams }: PageProps<"/auth/update-password">) {
  const params = await searchParams;
  if (typeof params.error === "string") redirect(INVALID_LINK);
  const token = typeof params.token === "string" && params.token ? params.token : null;
  if (token) return <UpdatePasswordForm appName="Platform console" token={token} />;
  const user = await getUser();
  if (!user) redirect(INVALID_LINK);
  return <UpdatePasswordForm appName="Platform console" email={user.email} />;
}
