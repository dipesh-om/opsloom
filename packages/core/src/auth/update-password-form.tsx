"use client";

import * as React from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { Loader2Icon } from "lucide-react";
import { Button } from "@wb/ui/components/button";
import { Label } from "@wb/ui/components/label";
import { authClient } from "./auth-client";
import { changePassword, resetPassword } from "./actions";
import { PASSWORD_MAX, PASSWORD_MIN } from "./password-policy";
import { AuthCard, AuthMessage, FieldError, PasswordInput, type AuthNotice } from "./auth-card";

const schema = z
  .object({
    current: z.string().optional(),
    password: z.string().min(PASSWORD_MIN, `At least ${PASSWORD_MIN} characters`).max(PASSWORD_MAX, `At most ${PASSWORD_MAX} characters`),
    confirm: z.string(),
  })
  .refine((v) => v.password === v.confirm, { path: ["confirm"], message: "Passwords don't match" });

/**
 * /auth/update-password. With `token` (a reset link: `?token=…`) it sets the new password with `resetPassword`;
 * without one it is for a signed-in user, who also gives the current password (`changePassword`).
 */
export function UpdatePasswordForm({ appName, email, token }: { appName: string; email?: string | null; token?: string | null }) {
  // The reset token is single-use but still a credential: take it out of the address bar and history entry.
  React.useEffect(() => {
    if (token && window.location.search) window.history.replaceState(null, "", window.location.pathname);
  }, [token]);
  const [message, setMessage] = React.useState<AuthNotice | null>(null);
  const form = useForm<z.infer<typeof schema>>({
    resolver: zodResolver(schema),
    defaultValues: { current: "", password: "", confirm: "" },
  });
  const { errors, isSubmitting } = form.formState;

  const onSubmit = form.handleSubmit(async ({ current, password }) => {
    setMessage(null);
    if (!token && !current) {
      setMessage({ kind: "error", text: "Enter your current password" });
      return;
    }
    const { error } = token
      ? await resetPassword(authClient, { newPassword: password, token })
      : await changePassword(authClient, { newPassword: password, currentPassword: current! });
    if (error) {
      setMessage({ kind: "error", text: error });
      return;
    }
    setMessage({ kind: "info", text: "Password updated. Taking you in…" });
    window.location.assign("/");
  });

  return (
    <AuthCard appName={appName} title="Choose a new password" tagline={email ?? undefined}>
      <form onSubmit={onSubmit} className="space-y-3" noValidate>
        {!token && (
          <div className="space-y-1.5">
            <Label htmlFor="current-password">Current password</Label>
            <PasswordInput id="current-password" autoComplete="current-password" autoFocus {...form.register("current")} />
          </div>
        )}
        <div className="space-y-1.5">
          <Label htmlFor="new-password">New password</Label>
          <PasswordInput
            id="new-password"
            autoComplete="new-password"
            autoFocus={!!token}
            aria-invalid={!!errors.password} aria-describedby={errors.password ? "new-password-error" : undefined}
            {...form.register("password")}
          />
          <FieldError id="new-password-error" error={errors.password} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="confirm-password">Confirm password</Label>
          <PasswordInput
            id="confirm-password"
            autoComplete="new-password"
            aria-invalid={!!errors.confirm} aria-describedby={errors.confirm ? "confirm-password-error" : undefined}
            {...form.register("confirm")}
          />
          <FieldError id="confirm-password-error" error={errors.confirm} />
        </div>
        <Button type="submit" className="w-full" disabled={isSubmitting}>
          {isSubmitting && <Loader2Icon className="animate-spin" />}
          Update password
        </Button>
      </form>
      <AuthMessage message={message} />
    </AuthCard>
  );
}
