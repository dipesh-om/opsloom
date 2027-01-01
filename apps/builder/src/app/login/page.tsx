import type { Metadata } from "next";
import { LoginForm, type LoginView } from "@wb/core/auth/login-form";
import { redirectIfSignedIn } from "@wb/core/server/workspace";

export const metadata: Metadata = { title: "Sign in" };

export default async function LoginPage({ searchParams }: PageProps<"/login">) {
  const params = await searchParams;
  const next = typeof params.next === "string" ? params.next : null;
  const error = typeof params.error === "string" ? params.error : null;
  const view: LoginView = params.view === "signup" || params.view === "reset" ? params.view : "signin";
  if (!error) await redirectIfSignedIn(next);
  return (
    <LoginForm
      appName="Opsloom"
      tagline="Design workflows, forms and modules"
      next={next}
      error={error}
      view={view}
      showDemoAccounts={process.env.NODE_ENV !== "production"}
    />
  );
}
