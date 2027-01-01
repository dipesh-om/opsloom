"use client";

import * as React from "react";
import { toast } from "sonner";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@wb/ui/components/alert-dialog";
import { Button } from "@wb/ui/components/button";
import { usePlatform } from "@wb/core/platform/react";
import type { MigrationRestartTimersResult } from "@wb/types";
import { restartOutcome, type RestartOutcome } from "./overdue-text";

/**
 * "Restart timers" for a run held at migration: asks first (it cannot be undone), then starts the current state's timers from
 * now. `onDone` runs after the server answered, whatever the answer was, so the list can refetch (a 409 means someone else got there first).
 * The server's own text is never shown: 409 and 403 get a plain sentence, anything else a generic one. `ariaLabel` tells this row's button from the others.
 */
export function RestartTimersButton({ runId, ariaLabel, onDone }: { runId: string; ariaLabel: string; onDone: (outcome: RestartOutcome) => void }) {
  const platform = usePlatform();
  const [open, setOpen] = React.useState(false);
  const [busy, setBusy] = React.useState(false);

  const restart = async () => {
    if (busy) return;
    setBusy(true);
    let outcome: RestartOutcome;
    try {
      await platform.post<MigrationRestartTimersResult>(`/v1/runs/${runId}/migration/restart-timers`);
      outcome = { kind: "restarted", message: "Timers restarted" };
      toast.success(outcome.message);
    } catch (e) {
      outcome = restartOutcome(e);
      if (outcome.kind === "already") toast.info(outcome.message);
      else toast.error(outcome.message);
    } finally {
      setBusy(false);
      setOpen(false);
    }
    onDone(outcome);
  };

  return (
    <AlertDialog open={open} onOpenChange={(o) => !busy && setOpen(o)}>
      <AlertDialogTrigger asChild>
        <Button type="button" variant="outline" className="max-sm:h-11 max-sm:w-full" aria-label={ariaLabel}>
          Restart timers
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Restart timers?</AlertDialogTitle>
          <AlertDialogDescription>Timers start from now. This can&apos;t be undone.</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy} className="max-sm:h-11">Cancel</AlertDialogCancel>
          {/* not AlertDialogAction: it closes the dialog before the request is done */}
          <Button type="button" className="max-sm:h-11" disabled={busy} onClick={() => void restart()}>
            Restart timers
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
