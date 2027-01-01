"use client";

import * as React from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { Loader2Icon, MailIcon } from "lucide-react";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { Label } from "@wb/ui/components/label";
import { Tabs, TabsList, TabsTrigger } from "@wb/ui/components/tabs";
import { authClient } from "./auth-client";
import { clearAccessToken } from "./access-token";
import { inviteTokenOf } from "./invite-token";
import { requestPasswordReset, sendMagicLink, signInWithPassword, signUpWithPassword, verifyBackupCode, verifyTotp } from "./actions";
import { PASSWORD_MAX, PASSWORD_MIN } from "./password-policy";
import { localMailHint, safeRedirectUrl } from "../urls";
import { AuthCard, AuthMessage, FieldError, PasswordInput, LinkButton, type SetMessage, type AuthNotice, type AuthBrand } from "./auth-card";

const passwordSchema = z.object({
  email: z.email("Enter a valid email"),
  // sign-in accepts any non-empty password: accounts made under an older policy must still get in
  password: z.string().min(1, "Enter your password").max(PASSWORD_MAX, "Too long"),
});
const emailSchema = z.object({ email: z.email("Enter a valid email") });
const signUpSchema = z.object({
  full_name: z.string().trim().min(1, "Enter your name").max(120, "Too long"),
  email: z.email("Enter a valid email"),
  password: z.string().min(PASSWORD_MIN, `At least ${PASSWORD_MIN} characters`).max(PASSWORD_MAX, `At most ${PASSWORD_MAX} characters`),
});

type Mode = "password" | "magic";
/**
 * Mail-based sign-in (magic link, "send me a reset link") is off until `NEXT_PUBLIC_AUTH_EMAIL=true` (set it once the API
 * has SMTP). Without it the card is email + password only and a forgotten password goes to a workspace admin, who can
 * give a one-time reset link on screen. Inlined at build time: literal property access only.
 */
const EMAIL_AUTH = process.env.NEXT_PUBLIC_AUTH_EMAIL === "true";
/** Which card the page shows: sign in (password / magic link), create an account, or request a reset link. */
export type LoginView = "signin" | "signup" | "reset";

const TITLES: Record<LoginView, (app: string) => string> = {
  signin: (app) => `Sign in to ${app}`,
  signup: (app) => `Create your ${app} account`,
  reset: () => "Reset your password",
};

/** `/auth/callback?next=…` on this origin (magic links, sign-up confirmation and reset links land there). */
function callbackUrl(next?: string | null) {
  const callback = new URL("/auth/callback", window.location.origin);
  if (next) callback.searchParams.set("next", next);
  return callback.toString();
}

export type LoginFormProps = {
  /** Product name shown above the card ("Opsloom"). */
  appName: string;
  tagline?: string;
  /** The workspace's login look; absent means the default look. */
  brand?: AuthBrand;
  /** The `next` query param: a path or an absolute URL on either app's origin. */
  next?: string | null;
  /** An error passed back in the URL (e.g. from /auth/callback). */
  error?: string | null;
  /** Shows the seeded demo accounts under the card (local dev). */
  showDemoAccounts?: boolean;
  /** Initial card (`/login?view=signup`). */
  view?: LoginView;
};

/**
 * Email + password and magic-link sign-in, sign-up and password-reset requests, shared by both apps' /login
 * pages. Magic and verification links land on /auth/callback (a redirect hop); reset links land on /auth/update-password?token=…
 */
export function LoginForm({ appName, tagline, brand, next, error, showDemoAccounts, view: initialView = "signin" }: LoginFormProps) {
  // Sign-up is by invitation only: the card exists only behind an invite link.
  const inviteToken = inviteTokenOf(next);
  const [view, setViewState] = React.useState<LoginView>(
    (initialView === "reset" && !EMAIL_AUTH) || (initialView === "signup" && !inviteToken) ? "signin" : initialView,
  );
  const [mode, setMode] = React.useState<Mode>("password");
  // SP1-01: the account has a second factor on; the session opens only after a code (no code or secret ever goes in the URL)
  const [secondFactor, setSecondFactor] = React.useState(false);
  const [email, setEmail] = React.useState("");
  const [message, setMessage] = React.useState<AuthNotice | null>(error ? { kind: "error", text: error } : null);

  const go = React.useCallback(() => {
    clearAccessToken();
    // Full navigation: `next` may be the other app, and server components must see the new cookie.
    window.location.assign(safeRedirectUrl(next, window.location.origin));
  }, [next]);

  const setView = (v: LoginView) => {
    setViewState(v);
    setMessage(null);
  };

  return (
    <AuthCard
      appName={appName}
      title={secondFactor ? "Enter your code" : TITLES[view](appName)}
      tagline={tagline}
      brand={brand}
      footer={
        secondFactor ? null : (
        <>
          <p className="mt-4 text-center text-sm text-muted-foreground">
            {view === "signin" ? (
              inviteToken ? (
                <>
                  Invited and new here? <LinkButton onClick={() => setView("signup")}>Create your account</LinkButton>
                </>
              ) : (
                <>No account? Ask a workspace admin for an invite link.</>
              )
            ) : (
              <>
                {view === "signup" ? "Already have an account? " : "Remembered it? "}
                <LinkButton onClick={() => setView("signin")}>Sign in</LinkButton>
              </>
            )}
          </p>
          {showDemoAccounts && view === "signin" && (
            <p className="mt-2 text-center text-xs text-muted-foreground">
              Demo: <code>alice@example.com</code>, <code>bob@example.com</code>, <code>carol@example.com</code> ·{" "}
              <code>password123</code>
            </p>
          )}
        </>
        )
      }
    >
      {view === "signin" && secondFactor && (
        <SecondFactorForm
          onDone={go}
          onMessage={setMessage}
          onBack={() => { setSecondFactor(false); setMessage(null); }}
          onRestart={() => setSecondFactor(false)}
        />
      )}
      {view === "signin" && !secondFactor && (
        <>
          {EMAIL_AUTH && (
            <Tabs value={mode} onValueChange={(v) => { setMode(v as Mode); setMessage(null); }} className="mb-4">
              <TabsList className="grid w-full grid-cols-2">
                <TabsTrigger value="password">Password</TabsTrigger>
                <TabsTrigger value="magic">Magic link</TabsTrigger>
              </TabsList>
            </Tabs>
          )}
          {mode === "password" || !EMAIL_AUTH ? (
            <PasswordForm onDone={go} email={email} onSecondFactor={(e) => { setEmail(e); setMessage(null); setSecondFactor(true); }} onMessage={setMessage} onForgot={() => setView("reset")} />
          ) : (
            <MagicForm next={next} onMessage={setMessage} />
          )}
        </>
      )}
      {view === "signup" && inviteToken && <SignUpForm next={next} inviteToken={inviteToken} onDone={go} onMessage={setMessage} />}
      {view === "reset" && <ResetForm onMessage={setMessage} />}
      <AuthMessage message={message} />
    </AuthCard>
  );
}

function PasswordForm({ email, onDone, onSecondFactor, onMessage, onForgot }: { email: string; onDone: () => void; onSecondFactor: (email: string) => void; onMessage: SetMessage; onForgot: () => void }) {
  const form = useForm<z.infer<typeof passwordSchema>>({
    resolver: zodResolver(passwordSchema),
    defaultValues: { email, password: "" },
  });
  const { errors, isSubmitting } = form.formState;

  const onSubmit = form.handleSubmit(async (values) => {
    onMessage(null);
    const { error, needsSecondFactor } = await signInWithPassword(authClient, values);
    if (error) {
      onMessage({ kind: "error", text: error });
      return;
    }
    if (needsSecondFactor) {
      onSecondFactor(values.email);
      return;
    }
    onDone();
  });

  return (
    <form onSubmit={onSubmit} className="space-y-3" noValidate>
      <div className="space-y-1.5">
        <Label htmlFor="login-email">Email</Label>
        <Input id="login-email" type="email" autoComplete="email" autoFocus={!email} aria-invalid={!!errors.email} aria-describedby={errors.email ? "login-email-error" : undefined} {...form.register("email")} />
        <FieldError id="login-email-error" error={errors.email} />
      </div>
      <div className="space-y-1.5">
        <div className="flex items-center justify-between">
          <Label htmlFor="login-password">Password</Label>
          {EMAIL_AUTH && (
            <button
              type="button"
              onClick={onForgot}
              className="text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
            >
              Forgot password?
            </button>
          )}
        </div>
        <PasswordInput
          id="login-password"
          autoComplete="current-password"
          autoFocus={!!email}
          aria-invalid={!!errors.password} aria-describedby={errors.password ? "login-password-error" : undefined}
          {...form.register("password")}
        />
        <FieldError id="login-password-error" error={errors.password} />
        {!EMAIL_AUTH && <p className="text-xs text-muted-foreground">Forgot it? Ask a workspace admin for a reset link.</p>}
      </div>
      <Button type="submit" className="w-full" disabled={isSubmitting}>
        {isSubmitting && <Loader2Icon className="animate-spin" />}
        Sign in
      </Button>
    </form>
  );
}

/**
 * Step two of a password sign-in for an account with a second factor: an authenticator-app code, or a recovery code
 * (each works once). A code lives only in this input: it is not stored, logged or put in a URL, and is cleared on an error.
 */
function SecondFactorForm({ onDone, onMessage, onBack, onRestart }: { onDone: () => void; onMessage: SetMessage; onBack: () => void; onRestart: () => void }) {
  const [recovery, setRecovery] = React.useState(false);
  const [code, setCode] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const input = React.useRef<HTMLInputElement>(null);
  React.useEffect(() => input.current?.focus(), [recovery]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!code.trim() || busy) return;
    setBusy(true);
    onMessage(null);
    const r = await (recovery ? verifyBackupCode : verifyTotp)(authClient, { code });
    if (r.error) {
      setBusy(false);
      setCode("");
      onMessage({ kind: "error", text: r.error });
      // The challenge is gone: back to the password step, keeping the explanation on screen.
      if (r.restart) onRestart();
      else input.current?.focus();
      return;
    }
    onDone();
  };

  return (
    <form onSubmit={submit} className="space-y-3" noValidate>
      <p className="text-sm text-muted-foreground">
        {recovery ? "Enter one of your recovery codes. Each one works once." : "Enter the 6-digit code from your authenticator app."}
      </p>
      <div className="space-y-1.5">
        <Label htmlFor="login-code">{recovery ? "Recovery code" : "Authenticator code"}</Label>
        <Input
          ref={input}
          id="login-code"
          value={code}
          onChange={(e) => setCode(e.target.value)}
          autoComplete="one-time-code"
          inputMode={recovery ? "text" : "numeric"}
          maxLength={recovery ? 40 : 10}
          spellCheck={false}
          autoCapitalize="off"
          className="font-mono tracking-widest"
        />
      </div>
      <Button type="submit" className="w-full" disabled={busy || !code.trim()}>
        {busy && <Loader2Icon className="animate-spin" />}
        Verify and sign in
      </Button>
      <p className="flex flex-wrap justify-between gap-2 text-sm text-muted-foreground">
        <LinkButton onClick={() => { setRecovery((r) => !r); setCode(""); onMessage(null); }}>
          {recovery ? "Use an authenticator code" : "Use a recovery code"}
        </LinkButton>
        <LinkButton onClick={onBack}>Back to password</LinkButton>
      </p>
    </form>
  );
}

function MagicForm({ next, onMessage }: { next?: string | null; onMessage: SetMessage }) {
  const form = useForm<z.infer<typeof emailSchema>>({
    resolver: zodResolver(emailSchema),
    defaultValues: { email: "" },
  });
  const { errors, isSubmitting } = form.formState;

  const onSubmit = form.handleSubmit(async ({ email }) => {
    onMessage(null);
    const { error } = await sendMagicLink(authClient, { email, callbackURL: callbackUrl(next) });
    if (error) {
      onMessage({ kind: "error", text: error });
      return;
    }
    onMessage({ kind: "info", text: `Check your inbox for a sign-in link.${localMailHint()}` });
  });

  return (
    <form onSubmit={onSubmit} className="space-y-3" noValidate>
      <div className="space-y-1.5">
        <Label htmlFor="magic-email">Email</Label>
        <Input id="magic-email" type="email" autoComplete="email" aria-invalid={!!errors.email} aria-describedby={errors.email ? "magic-email-error" : undefined} {...form.register("email")} />
        <FieldError id="magic-email-error" error={errors.email} />
      </div>
      <Button type="submit" className="w-full" disabled={isSubmitting}>
        {isSubmitting ? <Loader2Icon className="animate-spin" /> : <MailIcon />}
        Send magic link
      </Button>
    </form>
  );
}

function SignUpForm({ next, inviteToken, onDone, onMessage }: { next?: string | null; inviteToken: string; onDone: () => void; onMessage: SetMessage }) {
  const form = useForm<z.infer<typeof signUpSchema>>({
    resolver: zodResolver(signUpSchema),
    defaultValues: { full_name: "", email: "", password: "" },
  });
  const { errors, isSubmitting } = form.formState;

  const onSubmit = form.handleSubmit(async ({ full_name, email, password }) => {
    onMessage(null);
    const { signedIn, error } = await signUpWithPassword(authClient, {
      name: full_name,
      email,
      password,
      callbackURL: callbackUrl(next),
      inviteToken,
    });
    if (error) {
      onMessage({ kind: "error", text: error });
      return;
    }
    // Email verification off: signed in straight away.
    if (signedIn) {
      onDone();
      return;
    }
    onMessage({ kind: "info", text: "Check your inbox to confirm your email, then sign in." });
  });

  return (
    <form onSubmit={onSubmit} className="space-y-3" noValidate>
      <div className="space-y-1.5">
        <Label htmlFor="signup-name">Full name</Label>
        <Input id="signup-name" autoComplete="name" autoFocus aria-invalid={!!errors.full_name} aria-describedby={errors.full_name ? "signup-name-error" : undefined} {...form.register("full_name")} />
        <FieldError id="signup-name-error" error={errors.full_name} />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="signup-email">Email</Label>
        <Input id="signup-email" type="email" autoComplete="email" aria-invalid={!!errors.email} aria-describedby={errors.email ? "signup-email-error" : undefined} {...form.register("email")} />
        <FieldError id="signup-email-error" error={errors.email} />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="signup-password">Password</Label>
        <PasswordInput
          id="signup-password"
          autoComplete="new-password"
          aria-invalid={!!errors.password} aria-describedby={errors.password ? "signup-password-error" : undefined}
          {...form.register("password")}
        />
        <FieldError id="signup-password-error" error={errors.password} />
      </div>
      <Button type="submit" className="w-full" disabled={isSubmitting}>
        {isSubmitting && <Loader2Icon className="animate-spin" />}
        Create account
      </Button>
    </form>
  );
}

function ResetForm({ onMessage }: { onMessage: SetMessage }) {
  const form = useForm<z.infer<typeof emailSchema>>({
    resolver: zodResolver(emailSchema),
    defaultValues: { email: "" },
  });
  const { errors, isSubmitting } = form.formState;

  const onSubmit = form.handleSubmit(async ({ email }) => {
    onMessage(null);
    // The reset link lands on /auth/update-password?token=… (Better Auth appends the token to the callback URL).
    const { error } = await requestPasswordReset(authClient, { email, redirectTo: new URL("/auth/update-password", window.location.origin).toString() });
    if (error) {
      onMessage({ kind: "error", text: error });
      return;
    }
    onMessage({
      kind: "info",
      text: `If that email has an account, a reset link is on its way.${localMailHint()}`,
    });
  });

  return (
    <form onSubmit={onSubmit} className="space-y-3" noValidate>
      <p className="text-sm text-muted-foreground">We&apos;ll email you a link to choose a new password.</p>
      <div className="space-y-1.5">
        <Label htmlFor="reset-email">Email</Label>
        <Input id="reset-email" type="email" autoComplete="email" autoFocus aria-invalid={!!errors.email} aria-describedby={errors.email ? "reset-email-error" : undefined} {...form.register("email")} />
        <FieldError id="reset-email-error" error={errors.email} />
      </div>
      <Button type="submit" className="w-full" disabled={isSubmitting}>
        {isSubmitting ? <Loader2Icon className="animate-spin" /> : <MailIcon />}
        Send reset link
      </Button>
    </form>
  );
}
