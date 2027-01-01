"use client";

import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { MonitorSmartphoneIcon } from "lucide-react";
import type { RevokeOtherSessionsResult, SecurityEventDTO, SecurityStatusDTO, UserSessionDTO } from "@wb/types";
import { Badge } from "@wb/ui/components/badge";
import { Button } from "@wb/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@wb/ui/components/dialog";
import { sectionTitleClass } from "@wb/ui/lib/typography";
import { formatDateTime, relativeTime } from "../format";
import { usePlatform } from "../platform/react";
import { describeDevice, deviceDetail, eventLabel, revokedMessage, sessionsMessage } from "./sessions";

const STATUS_KEY = ["me", "security"] as const;
const SESSIONS_KEY = ["me", "sessions"] as const;
const EVENTS_KEY = ["me", "security-events"] as const;
const ERROR_CLASS = "rounded-md bg-destructive/10 px-3 py-2 text-xs text-red-800 dark:text-red-300";

type Confirm = { kind: "one"; session: UserSessionDTO } | { kind: "others" } | null;

/**
 * Account security, part two (SP1-01 PR 3): the signed-in user's devices (`GET /v1/me/sessions`, revoke one, sign out the others) and the
 * recent security events (`GET /v1/me/security-events`). Per user. An enrolled user on a session made without a code gets `mfa_required`
 * from the server; the buttons are off then and the page says why. No token, no secret is ever shown.
 */
export function SessionsPanel() {
  const platform = usePlatform();
  const qc = useQueryClient();
  const status = useQuery({ queryKey: STATUS_KEY, queryFn: () => platform.get<SecurityStatusDTO>("/v1/me/security") });
  const sessions = useQuery({ queryKey: SESSIONS_KEY, queryFn: () => platform.get<UserSessionDTO[]>("/v1/me/sessions") });
  const events = useQuery({ queryKey: EVENTS_KEY, queryFn: () => platform.get<SecurityEventDTO[]>("/v1/me/security-events") });
  const [confirm, setConfirm] = React.useState<Confirm>(null);
  const [note, setNote] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [revoking, setRevoking] = React.useState<string | null>(null);

  const needsCode = !!status.data?.twoFactorEnabled && status.data.aal !== "aal2";
  const reload = () => Promise.all([qc.invalidateQueries({ queryKey: SESSIONS_KEY }), qc.invalidateQueries({ queryKey: EVENTS_KEY }), qc.invalidateQueries({ queryKey: STATUS_KEY })]);

  const noteRef = React.useRef<HTMLDivElement>(null);
  // the clicked button is gone after a reload: focus goes to the status note
  const focusNote = () => requestAnimationFrame(() => noteRef.current?.focus());

  const fail = (e: unknown) => {
    const r = sessionsMessage(e);
    if (r.signedOut) {
      window.location.assign("/login");
      return;
    }
    setError(r.message);
    if (r.gone) void reload();
  };

  const revoke = useMutation({
    mutationFn: (s: UserSessionDTO) => platform.del(`/v1/me/sessions/${s.id}`),
    onMutate: (s) => setRevoking(s.id),
    onSuccess: async (_d, s) => {
      setConfirm(null);
      if (s.current) {
        // this device's own session is gone: nothing more can be read; back to sign-in
        window.location.assign("/login");
        return;
      }
      setError(null);
      setNote("That device was signed out.");
      await reload();
      focusNote();
    },
    onError: (e) => {
      setConfirm(null);
      setNote(null);
      fail(e);
    },
    onSettled: () => setRevoking(null),
  });

  const revokeOthers = useMutation({
    mutationFn: () => platform.post<RevokeOtherSessionsResult>("/v1/me/sessions/revoke-others"),
    onSuccess: async (r) => {
      setConfirm(null);
      setError(null);
      setNote(revokedMessage(r.revoked));
      await reload();
      focusNote();
    },
    onError: (e) => {
      setConfirm(null);
      setNote(null);
      fail(e);
    },
  });

  const list = sessions.data ?? [];
  const others = list.filter((s) => !s.current).length;
  const busy = revoke.isPending || revokeOthers.isPending;

  return (
    <div className="mx-auto w-full max-w-2xl space-y-6 px-4 pb-8">
      <section aria-labelledby="sessions-title" className="space-y-4 rounded-lg border bg-card p-5 text-card-foreground" data-testid="sessions-panel">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 id="sessions-title" className={sectionTitleClass}>Where you are signed in</h2>
          <Button type="button" variant="outline" size="sm" disabled={others === 0 || needsCode || busy}
            aria-describedby={needsCode ? "mfa-aal1" : undefined} onClick={() => { setNote(null); setError(null); setConfirm({ kind: "others" }); }} data-testid="sessions-revoke-others">
            Sign out other devices
          </Button>
        </div>
        <div ref={noteRef} tabIndex={-1} role="status" aria-live="polite" className="text-xs text-muted-foreground outline-none" data-testid="sessions-note">{note ?? ""}</div>
        {error && <p role="alert" className={ERROR_CLASS} data-testid="sessions-error">{error}</p>}
        {sessions.isPending && <p role="status" className="text-sm text-muted-foreground">Loading…</p>}
        {sessions.isError && (
          <p role="alert" className={ERROR_CLASS}>
            Could not load your devices.{" "}
            <button type="button" className="underline" onClick={() => void sessions.refetch()}>Try again</button>
          </p>
        )}
        {sessions.data && (
          <ul className="divide-y rounded-md border" data-testid="sessions-list">
            {list.map((s) => (
              <li key={s.id} className="flex flex-col gap-2 p-3 sm:flex-row sm:items-center sm:justify-between" data-testid="session-row" data-current={s.current}>
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <MonitorSmartphoneIcon className="size-4 text-muted-foreground" aria-hidden="true" />
                    <span className="text-sm font-medium">{describeDevice(s.userAgent)}</span>
                    {s.current && <Badge variant="default">This device</Badge>}
                    {s.aal2 && <Badge variant="secondary">Code verified</Badge>}
                  </div>
                  <p className="break-words text-xs text-muted-foreground">
                    {s.ipAddress ? `${s.ipAddress} · ` : ""}Signed in {formatDateTime(s.createdAt)} · Last active {relativeTime(s.lastSeenAt)}
                  </p>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={needsCode || busy}
                  aria-describedby={needsCode ? "mfa-aal1" : undefined}
                  aria-label={s.current ? "Sign out this device" : `Sign out ${deviceDetail(s.userAgent, s.lastSeenAt, s.ipAddress)}`}
                  onClick={() => { setNote(null); setError(null); setConfirm({ kind: "one", session: s }); }}
                  data-testid="session-revoke"
                >
                  {revoking === s.id ? "Signing out…" : "Sign out"}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="events-title" className="space-y-4 rounded-lg border bg-card p-5 text-card-foreground">
        <h2 id="events-title" className={sectionTitleClass}>Recent security activity</h2>
        {events.isPending && <p role="status" className="text-sm text-muted-foreground">Loading…</p>}
        {events.isError && (
          <p role="alert" className={ERROR_CLASS}>
            Could not load your activity.{" "}
            <button type="button" className="underline" onClick={() => void events.refetch()}>Try again</button>
          </p>
        )}
        {events.data && events.data.length === 0 && <p className="text-sm text-muted-foreground">Nothing yet.</p>}
        {events.data && events.data.length > 0 && (
          <ul className="divide-y rounded-md border" data-testid="events-list">
            {events.data.map((ev) => (
              <li key={ev.id} className="flex flex-col gap-0.5 p-3" data-testid="event-row" data-kind={ev.kind}>
                <span className="text-sm">{eventLabel(ev.kind)}</span>
                <span className="break-words text-xs text-muted-foreground">
                  {formatDateTime(ev.createdAt)}
                  {ev.userAgent ? ` · ${describeDevice(ev.userAgent)}` : ""}
                  {ev.ipAddress ? ` · ${ev.ipAddress}` : ""}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <Dialog open={confirm !== null} onOpenChange={(o) => { if (!o && !busy) setConfirm(null); }}>
        <DialogContent data-testid="sessions-confirm">
          {confirm?.kind === "one" && (
            <DialogHeader>
              <DialogTitle>Sign out this device?</DialogTitle>
              <DialogDescription>
                {confirm.session.current
                  ? "This is the device you are using now. You will be signed out here and taken to the sign-in page."
                  : `${deviceDetail(confirm.session.userAgent, confirm.session.lastSeenAt, confirm.session.ipAddress)} will be signed out and must sign in again.`}
              </DialogDescription>
            </DialogHeader>
          )}
          {confirm?.kind === "others" && (
            <DialogHeader>
              <DialogTitle>Sign out other devices?</DialogTitle>
              <DialogDescription>Every device except this one will be signed out and must sign in again. This device stays signed in.</DialogDescription>
            </DialogHeader>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setConfirm(null)} disabled={busy}>Cancel</Button>
            <Button
              type="button"
              variant="destructive"
              disabled={busy}
              data-testid="sessions-confirm-go"
              onClick={() => {
                if (confirm?.kind === "one") revoke.mutate(confirm.session);
                else if (confirm?.kind === "others") revokeOthers.mutate();
              }}
            >
              {busy ? "Signing out…" : "Sign out"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
