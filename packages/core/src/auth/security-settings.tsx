"use client";

import * as React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { DownloadIcon, Loader2Icon, ShieldCheckIcon, ShieldOffIcon } from "lucide-react";
import type { SecurityStatusDTO } from "@wb/types";
import { Badge } from "@wb/ui/components/badge";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { Label } from "@wb/ui/components/label";
import { CopyButton } from "@wb/ui/blocks/copy-button";
import { sectionTitleClass } from "@wb/ui/lib/typography";
import { usePlatform } from "../platform/react";
import { clearAccessToken } from "./access-token";
import { authClient } from "./auth-client";
import { PasswordInput } from "./auth-card";
import {
  confirmTwoFactor,
  disableTwoFactor,
  enableTwoFactor,
  formatSetupKey,
  recoveryCodesFile,
  regenerateRecoveryCodes,
  securityFlowReducer,
  type SecurityFlow,
} from "./security";

const STATUS_KEY = ["me", "security"] as const;
const ERROR_CLASS = "rounded-md bg-destructive/10 px-3 py-2 text-xs text-red-800 dark:text-red-300";

/**
 * Account security (SP1-01): the second factor of the signed-in user (per user, not per workspace). Status from
 * `GET /v1/me/security`; enrol (password, QR + setup key, a code to confirm, recovery codes shown once), regenerate the
 * recovery codes, disable. Passwords and codes live only in component state; recovery codes only in memory until acknowledged.
 */
export function SecuritySettings({ appName }: { appName: string }) {
  const platform = usePlatform();
  const qc = useQueryClient();
  const status = useQuery({ queryKey: STATUS_KEY, queryFn: () => platform.get<SecurityStatusDTO>("/v1/me/security") });
  const [flow, dispatch] = React.useReducer(securityFlowReducer, { step: "idle" } as SecurityFlow);
  const [note, setNote] = React.useState<string | null>(null);

  // The session (and so the platform token's `sid`) changes when the factor is switched on or off: drop the cached token, reload.
  const refresh = async () => {
    clearAccessToken();
    await qc.invalidateQueries({ queryKey: STATUS_KEY });
    void qc.invalidateQueries({ queryKey: ["me", "sessions"] }); // the factor on/off ends other sessions and adds an event
    void qc.invalidateQueries({ queryKey: ["me", "security-events"] });
  };

  // The page was out of date (already on / already off): back to the main screen with the plain message, and reload the status.
  const stale = async (message: string | undefined): Promise<null> => {
    dispatch({ type: "cancel" });
    setNote(message ?? null);
    await refresh();
    return null;
  };

  // Focus follows the step: back on the main screen it goes to the card heading (the step's own form is gone).
  const heading = React.useRef<HTMLHeadingElement>(null);
  const lastStep = React.useRef(flow.step);
  React.useEffect(() => {
    if (flow.step === "idle" && lastStep.current !== "idle") heading.current?.focus();
    lastStep.current = flow.step;
  }, [flow.step]);

  const s = status.data;
  return (
    <div className="mx-auto w-full max-w-2xl space-y-6 px-4 py-8">
      <header className="space-y-1">
        <h1 className="text-xl font-semibold">Account security</h1>
        <p className="text-sm text-muted-foreground">Settings for your own sign-in. They apply to every workspace you belong to.</p>
      </header>

      <section aria-labelledby="mfa-title" className="space-y-4 rounded-lg border bg-card p-5 text-card-foreground">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 id="mfa-title" ref={heading} tabIndex={-1} className={`${sectionTitleClass} outline-none`}>Two-step verification</h2>
          {s && (
            <Badge variant={s.twoFactorEnabled ? "default" : "secondary"} data-testid="mfa-status">
              {s.twoFactorEnabled ? <ShieldCheckIcon /> : <ShieldOffIcon />}
              {s.twoFactorEnabled ? "On" : "Off"}
            </Badge>
          )}
        </div>

        {status.isPending && <p role="status" className="text-sm text-muted-foreground">Loading…</p>}
        {status.isError && (
          <p role="alert" className={ERROR_CLASS}>
            Could not load your security settings.{" "}
            <button type="button" className="underline" onClick={() => void status.refetch()}>Try again</button>
          </p>
        )}

        {s && flow.step === "idle" && (
          <>
            {note && <p role="status" className="rounded-md bg-primary/10 px-3 py-2 text-xs text-primary">{note}</p>}
            {s.twoFactorEnabled ? (
              <div className="space-y-4">
                <p className="text-sm text-muted-foreground">
                  Signing in asks for a code from your authenticator app after your password.{" "}
                  <span data-testid="mfa-codes-left">
                    You have {s.recoveryCodesLeft} recovery {s.recoveryCodesLeft === 1 ? "code" : "codes"} left.
                  </span>
                </p>
                {s.mfaRequiredByPolicy && (
                  <p id="mfa-policy-note" className="rounded-md bg-muted px-3 py-2 text-xs text-foreground" data-testid="mfa-policy-note">
                    A workspace you belong to requires two-step verification, so you cannot turn it off. You can still get new recovery codes.
                  </p>
                )}
                {s.aal !== "aal2" && (
                  <div id="mfa-aal1" role="status" className="rounded-md bg-muted px-3 py-2 text-xs text-foreground" data-testid="mfa-aal1">
                    This session was not opened with a code, so changing these settings needs a new sign-in with your code.{" "}
                    <SignOutButton />
                  </div>
                )}
                <div className="flex flex-wrap gap-2">
                  <Button type="button" variant="outline" disabled={s.aal !== "aal2"} onClick={() => { setNote(null); dispatch({ type: "start_regenerate" }); }}>
                    New recovery codes
                  </Button>
                  <Button type="button" variant="outline" disabled={s.aal !== "aal2" || s.mfaRequiredByPolicy} aria-describedby={s.mfaRequiredByPolicy ? "mfa-policy-note" : undefined} onClick={() => { setNote(null); dispatch({ type: "start_disable" }); }}>
                    Turn off
                  </Button>
                </div>
              </div>
            ) : (
              <div className="space-y-4">
                <p className="text-sm text-muted-foreground">
                  Add a second step to signing in: a 6-digit code from an authenticator app on your phone. Turning it on also gives you
                  recovery codes for when you do not have the phone.
                </p>
                <Button type="button" onClick={() => { setNote(null); dispatch({ type: "start_enrol" }); }}>Turn on</Button>
              </div>
            )}
          </>
        )}

        {s && flow.step === "enrol_password" && (
          <PasswordStep
            title="Confirm it is you"
            help="Enter your password to start. Magic-link accounts without a password cannot turn this on yet."
            submitLabel="Continue"
            onCancel={() => dispatch({ type: "cancel" })}
            onSubmit={async (password) => {
              const r = await enableTwoFactor(authClient, { password });
              if (r.refresh) return stale(r.error);
              if (r.error || !r.totpURI || !r.secret || !r.backupCodes) return r.error ?? "Something went wrong. Try again.";
              dispatch({ type: "enrol_started", totpURI: r.totpURI, secret: r.secret, backupCodes: r.backupCodes });
              return null;
            }}
          />
        )}

        {s && flow.step === "enrol_confirm" && (
          <EnrolConfirm
            appName={appName}
            totpURI={flow.totpURI}
            secret={flow.secret}
            onCancel={() => dispatch({ type: "cancel" })}
            onConfirm={async (code) => {
              const r = await confirmTwoFactor(authClient, { code });
              if (r.error) return r.error;
              dispatch({ type: "confirmed" });
              await refresh();
              return null;
            }}
          />
        )}

        {s && flow.step === "codes" && (
          <RecoveryCodes
            appName={appName}
            codes={flow.codes}
            reason={flow.reason}
            onDone={() => {
              dispatch({ type: "acknowledged" });
              setNote(flow.reason === "enrolled" ? "Two-step verification is on." : "Your new recovery codes are active. The old ones no longer work.");
            }}
          />
        )}

        {s && flow.step === "regenerate_password" && (
          <PasswordStep
            title="Make new recovery codes"
            help="Your current recovery codes stop working. Enter your password to make a new set."
            submitLabel="Make new codes"
            onCancel={() => dispatch({ type: "cancel" })}
            onSubmit={async (password) => {
              const r = await regenerateRecoveryCodes(authClient, { password });
              if (r.refresh) return stale(r.error);
              if (r.error || !r.backupCodes) return r.error ?? "Something went wrong. Try again.";
              dispatch({ type: "regenerated", codes: r.backupCodes });
              await refresh();
              return null;
            }}
          />
        )}

        {s && flow.step === "disable_confirm" && (
          <PasswordStep
            title="Turn off two-step verification?"
            help="Signing in will need only your password again, your recovery codes stop working, and every other device is signed out. This device stays signed in."
            submitLabel="Turn off"
            destructive
            onCancel={() => dispatch({ type: "cancel" })}
            onSubmit={async (password) => {
              const r = await disableTwoFactor(authClient, { password });
              if (r.refresh) return stale(r.error);
              if (r.error) return r.error;
              dispatch({ type: "disabled" });
              setNote("Two-step verification is off. Other devices were signed out.");
              await refresh();
              return null;
            }}
          />
        )}
      </section>
    </div>
  );
}

/** A plain form post: ends this session and returns to the sign-in page (same route the app menus use). */
function SignOutButton() {
  return (
    <form method="post" action="/auth/signout" className="inline">
      <button type="submit" className="font-medium underline underline-offset-4">Sign out</button>
    </form>
  );
}

function PasswordStep({
  title,
  help,
  submitLabel,
  destructive,
  onSubmit,
  onCancel,
}: {
  title: string;
  help: string;
  submitLabel: string;
  destructive?: boolean;
  /** Resolves an error message, or null when the step is done. */
  onSubmit: (password: string) => Promise<string | null>;
  onCancel: () => void;
}) {
  const [password, setPassword] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const input = React.useRef<HTMLInputElement>(null);
  const mounted = React.useRef(true);
  React.useEffect(() => {
    mounted.current = true; // StrictMode runs the cleanup once and re-runs the effect
    return () => { mounted.current = false; };
  }, []);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!password || busy) return;
    setBusy(true);
    setError(null);
    const message = await onSubmit(password);
    if (!mounted.current) return;
    setBusy(false);
    if (message) {
      setError(message);
      setPassword("");
      input.current?.focus();
    }
  };

  return (
    <form onSubmit={submit} className="space-y-3" noValidate aria-label={title}>
      <h3 className={sectionTitleClass}>{title}</h3>
      <p className="text-sm text-muted-foreground">{help}</p>
      <div className="space-y-1.5">
        <Label htmlFor="security-password">Password</Label>
        <PasswordInput
          id="security-password"
          ref={input}
          autoComplete="current-password"
          autoFocus
          aria-invalid={!!error}
          aria-describedby={error ? "security-password-error" : undefined}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </div>
      {error && <p id="security-password-error" role="alert" className={ERROR_CLASS}>{error}</p>}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" variant={destructive ? "destructive" : "default"} disabled={busy || !password}>
          {busy && <Loader2Icon className="animate-spin" />}
          {submitLabel}
        </Button>
        <Button type="button" variant="outline" onClick={onCancel} disabled={busy}>Cancel</Button>
      </div>
    </form>
  );
}

/** The QR is drawn in the browser from the otpauth URI (an inline SVG image): nothing is sent anywhere, and the setup key is always shown too. */
function EnrolConfirm({
  appName,
  totpURI,
  secret,
  onConfirm,
  onCancel,
}: {
  appName: string;
  totpURI: string;
  secret: string;
  onConfirm: (code: string) => Promise<string | null>;
  onCancel: () => void;
}) {
  const codeInput = React.useRef<HTMLInputElement>(null);
  const [qr, setQr] = React.useState<string | null>(null);
  const [code, setCode] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const mounted = React.useRef(true);
  React.useEffect(() => {
    mounted.current = true; // StrictMode runs the cleanup once and re-runs the effect
    return () => { mounted.current = false; };
  }, []);

  React.useEffect(() => {
    let live = true;
    void import("qrcode")
      .then((m) => (m.default ?? m).toString(totpURI, { type: "svg", margin: 1, width: 176 }))
      .then((svg) => live && setQr(`data:image/svg+xml;utf8,${encodeURIComponent(svg)}`))
      .catch(() => live && setQr(null)); // the setup key below still works
    return () => {
      live = false;
    };
  }, [totpURI]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!code.trim() || busy) return;
    setBusy(true);
    setError(null);
    const message = await onConfirm(code);
    if (!mounted.current) return;
    setBusy(false);
    if (message) {
      setError(message);
      setCode("");
      codeInput.current?.focus();
    }
  };

  return (
    <form onSubmit={submit} className="space-y-4" noValidate aria-label="Set up your authenticator app">
      <h3 className={sectionTitleClass}>Set up your authenticator app</h3>
      <ol className="list-decimal space-y-1 pl-5 text-sm text-muted-foreground">
        <li>Open an authenticator app (for example Google Authenticator, 1Password or Authy).</li>
        <li>Scan the QR code, or choose "enter a setup key" and type the key below.</li>
        <li>Enter the 6-digit code the app shows for {appName}.</li>
      </ol>
      <div className="flex flex-wrap items-start gap-4">
        {qr && (
          // white behind the code keeps it scannable in dark mode
          <div className="rounded-md border bg-white p-1">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={qr} alt="QR code for the setup key below" width={176} height={176} data-testid="mfa-qr" />
          </div>
        )}
        <div className="min-w-0 flex-1 basis-56 space-y-2">
          <p className="text-xs text-muted-foreground">Setup key</p>
          <p className="font-mono text-sm tracking-wider break-all" data-testid="mfa-setup-key">{formatSetupKey(secret)}</p>
          <CopyButton text={secret} label="Copy key" />
        </div>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="security-code">Code from the app</Label>
        <Input
          id="security-code"
          ref={codeInput}
          autoFocus
          aria-invalid={!!error}
          aria-describedby={error ? "security-code-error" : undefined}
          value={code}
          onChange={(e) => setCode(e.target.value)}
          autoComplete="one-time-code"
          inputMode="numeric"
          maxLength={10}
          spellCheck={false}
          className="max-w-48 font-mono tracking-widest"
        />
      </div>
      {error && <p id="security-code-error" role="alert" className={ERROR_CLASS}>{error}</p>}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={busy || !code.trim()}>
          {busy && <Loader2Icon className="animate-spin" />}
          Turn on
        </Button>
        <Button type="button" variant="outline" onClick={onCancel} disabled={busy}>Cancel</Button>
      </div>
    </form>
  );
}

/** Shown once: the person must tick that they saved the codes before the screen can be left. */
function RecoveryCodes({ appName, codes, reason, onDone }: { appName: string; codes: string[]; reason: "enrolled" | "regenerated"; onDone: () => void }) {
  const [saved, setSaved] = React.useState(false);
  const title = React.useRef<HTMLHeadingElement>(null);
  React.useEffect(() => title.current?.focus(), []);
  const download = () => {
    const url = URL.createObjectURL(new Blob([recoveryCodesFile(codes, appName)], { type: "text/plain" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = "recovery-codes.txt";
    document.body.appendChild(a);
    a.click();
    a.remove();
    // revoked after a tick: some browsers start the download after click() returns
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return (
    <div className="space-y-4" role="region" aria-label="Recovery codes">
      <h3 ref={title} tabIndex={-1} className={`${sectionTitleClass} outline-none`}>{reason === "enrolled" ? "Two-step verification is on. Save your recovery codes" : "Your new recovery codes"}</h3>
      <p className="text-sm text-muted-foreground">
        Each code works once, for when you cannot use your authenticator app. They are shown only now: if you lose them, make a new set.
      </p>
      <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2" data-testid="mfa-recovery-codes">
        {codes.map((c) => (
          <li key={c} className="rounded-md border bg-muted/40 px-3 py-1.5 font-mono text-sm">{c}</li>
        ))}
      </ul>
      <div className="flex flex-wrap gap-2">
        <CopyButton text={codes.join("\n")} label="Copy codes" />
        <Button type="button" variant="outline" size="sm" onClick={download}>
          <DownloadIcon />
          Download
        </Button>
      </div>
      <div className="flex items-center gap-2">
        <input id="security-saved" type="checkbox" className="size-4" checked={saved} onChange={(e) => setSaved(e.target.checked)} />
        <Label htmlFor="security-saved">I saved these codes somewhere safe</Label>
      </div>
      <Button type="button" disabled={!saved} onClick={onDone}>Done</Button>
    </div>
  );
}
