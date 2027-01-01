"use client";

import * as React from "react";
import { EyeIcon, EyeOffIcon } from "lucide-react";
import { Input } from "@wb/ui/components/input";
import { cn } from "@wb/ui/lib/utils";

/** A workspace's login look (CE-A2): the page passes only values it has already checked (https logo, contrast-checked colour). */
export type AuthBrand = { logoUrl?: string | null; primaryColor?: string | null };

export type AuthNotice = { kind: "error" | "info"; text: string };
export type SetMessage = (m: AuthNotice | null) => void;

/** The centred card shared by /login and /auth/update-password. */
export function AuthCard({
  appName,
  title,
  tagline,
  brand,
  footer,
  children,
}: {
  appName: string;
  title: string;
  tagline?: string;
  brand?: AuthBrand;
  footer?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <main className="flex min-h-dvh items-center justify-center bg-muted/40 p-4">
      <div className="w-full max-w-[360px]">
        <div className="mb-5 flex flex-col items-center text-center">
          {brand?.logoUrl ? (
            // eslint-disable-next-line @next/next/no-img-element -- an arbitrary https host a workspace chose; not optimisable
            <img src={brand.logoUrl} alt="" className="mb-3 size-9 rounded-lg object-contain" />
          ) : (
            <div
              className="mb-3 flex size-9 items-center justify-center rounded-lg bg-primary text-base font-bold text-primary-foreground"
              style={brand?.primaryColor ? { backgroundColor: brand.primaryColor, color: "#fff" } : undefined}
            >
              {appName.charAt(0)}
            </div>
          )}
          <h1 className="text-lg font-semibold">{title}</h1>
          {tagline && <p className="text-sm text-muted-foreground">{tagline}</p>}
        </div>
        <div className="rounded-lg border bg-card p-5 shadow-xs">{children}</div>
        {footer}
      </div>
    </main>
  );
}

export function AuthMessage({ message }: { message: AuthNotice | null }) {
  if (!message) return null;
  return (
    <p
      role={message.kind === "error" ? "alert" : "status"}
      className={cn(
        "mt-3 rounded-md px-3 py-2 text-xs",
        message.kind === "error" ? "bg-destructive/10 text-red-800 dark:text-red-300" : "bg-primary/10 text-primary",
      )}
    >
      {message.text}
    </p>
  );
}

/** Give it `id` = `<input id>-error` and point the input's aria-describedby at it. */
export function FieldError({ id, error }: { id?: string; error?: { message?: string } }) {
  if (!error?.message) return null;
  return (
    <p id={id} role="alert" className="text-xs text-destructive">
      {error.message}
    </p>
  );
}

/** A password input with a show / hide toggle. */
export function PasswordInput(props: Omit<React.ComponentProps<typeof Input>, "type">) {
  const [shown, setShown] = React.useState(false);
  return (
    <div className="relative">
      <Input {...props} type={shown ? "text" : "password"} className={cn("pr-9", props.className)} />
      <button
        type="button"
        aria-pressed={shown}
        aria-label="Show password"
        onClick={() => setShown((v) => !v)}
        className="absolute top-1/2 right-1 flex size-6 -translate-y-1/2 items-center justify-center rounded-sm text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
      >
        {shown ? <EyeOffIcon className="size-4" /> : <EyeIcon className="size-4" />}
      </button>
    </div>
  );
}

export function LinkButton({ onClick, children }: { onClick: () => void; children: React.ReactNode }) {
  return (
    <button type="button" onClick={onClick} className="font-medium text-primary underline-offset-4 hover:underline">
      {children}
    </button>
  );
}
