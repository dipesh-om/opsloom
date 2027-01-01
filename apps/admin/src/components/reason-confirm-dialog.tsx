"use client";

import * as React from "react";
import { Button } from "@wb/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@wb/ui/components/dialog";
import { Input } from "@wb/ui/components/input";
import { Textarea } from "@wb/ui/components/textarea";
import { Field } from "@wb/ui/blocks/field";
import { errorMessage } from "@/lib/errors";
import { MIN_REASON, canConfirm } from "@/lib/reason";

export type ReasonConfirmDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: React.ReactNode;
  confirmLabel: string;
  destructive?: boolean;
  /** When set, the user must type exactly this text (the workspace slug for a delete). */
  requiredText?: string;
  /** Fields of the action itself (a role picker, quota inputs), rendered above the reason. */
  children?: React.ReactNode;
  /** Extra condition from `children` (a field is filled in). */
  extraValid?: boolean;
  /** Runs the action. Throw to keep the dialog open and show the error. */
  onConfirm: (input: { reason: string; typed: string }) => Promise<void>;
};

/**
 * Every console action goes through this: a reason of at least 10 characters (it lands in the audit log), an optional
 * typed confirmation, and a destructive style. Shows the platform error in words and stays open on failure.
 */
export function ReasonConfirmDialog(p: ReasonConfirmDialogProps) {
  // Radix unmounts the content when closed, so the form below starts empty every time the dialog opens.
  return (
    <Dialog open={p.open} onOpenChange={p.onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <ReasonForm {...p} />
      </DialogContent>
    </Dialog>
  );
}

function ReasonForm(p: ReasonConfirmDialogProps) {
  const [reason, setReason] = React.useState("");
  const [typed, setTyped] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const { onOpenChange } = p;

  const ok = canConfirm(reason, typed, p.requiredText) && p.extraValid !== false;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!ok || busy) return;
    setBusy(true);
    setError(null);
    try {
      await p.onConfirm({ reason: reason.trim(), typed });
      onOpenChange(false);
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="grid gap-4">
      <DialogHeader>
        <DialogTitle>{p.title}</DialogTitle>
        {p.description && <DialogDescription>{p.description}</DialogDescription>}
      </DialogHeader>
      {p.children}
      <Field
        label="Reason"
        htmlFor="reason-confirm-reason"
        help={`At least ${MIN_REASON} characters. It is saved in the audit log.`}
        required
      >
        <Textarea id="reason-confirm-reason" rows={3} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} />
      </Field>
      {p.requiredText !== undefined && (
        <Field label={`Type ${p.requiredText} to confirm`} htmlFor="reason-confirm-typed" required>
          <Input
            id="reason-confirm-typed"
            autoComplete="off"
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            placeholder={p.requiredText}
          />
        </Field>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <DialogFooter>
        <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={busy}>
          Cancel
        </Button>
        <Button type="submit" variant={p.destructive ? "destructive" : "default"} disabled={!ok || busy}>
          {busy ? "Working…" : p.confirmLabel}
        </Button>
      </DialogFooter>
    </form>
  );
}
