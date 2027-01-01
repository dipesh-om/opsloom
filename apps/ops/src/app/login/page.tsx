import type { Metadata } from "next";
import { headers } from "next/headers";
import { LoginForm, type LoginView } from "@wb/core/auth/login-form";
import { platformUrl } from "@wb/core/platform/server";
import { redirectIfSignedIn } from "@wb/core/server/workspace";
import { brandingQueryOf, loadLoginBranding } from "../../lib/login-branding";

export const metadata: Metadata = { title: "Sign in" };

export default async function LoginPage({ searchParams }: PageProps<"/login">) {
  const params = await searchParams;
  const next = typeof params.next === "string" ? params.next : null;
  const error = typeof params.error === "string" ? params.error : null;
  const view: LoginView = params.view === "signup" || params.view === "reset" ? params.view : "signin";
  if (!error) await redirectIfSignedIn(next);
  // Branded look for the workspace this sign-in is for; any lookup failure (429 included) keeps the default branding.
  const query = brandingQueryOf(next, (await headers()).get("host"));
  const brand = await loadLoginBranding(query, { baseUrl: platformUrl() });
  return (
    <LoginForm
      appName={brand?.name ?? "Opsloom"}
      brand={brand ?? undefined}
      tagline="Work your records and tasks"
      next={next}
      error={error}
      view={view}
      showDemoAccounts={process.env.NODE_ENV !== "production"}
    />
  );
}
