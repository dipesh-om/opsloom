"use client";

import * as React from "react";
import type { StateDTO } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@wb/ui/components/dialog";
import { Input } from "@wb/ui/components/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { Field } from "@wb/ui/blocks/field";

/** Names a new state. The key is derived from the name by the caller. */
/** Where focus goes when a dialog closes (Escape, Cancel or done): the control that opened it. The dialog has no trigger of its own, so without this focus lands on the page body. */
function returnFocusTo(ref?: React.RefObject<HTMLElement | null>) {
  return (e: Event) => {
    const el = ref?.current;
    if (!el?.isConnected) return;
    e.preventDefault();
    el.focus();
  };
}

export function AddStateDialog({
  open,
  onOpenChange,
  onAdd,
  returnFocus,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  onAdd: (name: string) => Promise<string | null>;
  returnFocus?: React.RefObject<HTMLElement | null>;
}) {
  const [name, setName] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        onOpenChange(o);
        if (!o) setError(null);
      }}
    >
      <DialogContent className="sm:max-w-sm" onCloseAutoFocus={returnFocusTo(returnFocus)}>
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (!name.trim()) return;
            setBusy(true);
            setError(null);
            const err = await onAdd(name.trim());
            setBusy(false);
            if (err) setError(err);
            else setName("");
          }}
          className="space-y-4"
        >
          <DialogHeader>
            <DialogTitle>Add state</DialogTitle>
            <DialogDescription>For a bound workflow the state key becomes an option of the status column when you publish.</DialogDescription>
          </DialogHeader>
          <Field label="State name" htmlFor="state-name" error={error}>
            <Input id="state-name" autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Review" />
          </Field>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy || !name.trim()}>
              Add state
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Names a transition and picks its two states (dragging between two states on the canvas does the same). */
export function AddTransitionDialog({
  open,
  onOpenChange,
  states,
  onAdd,
  returnFocus,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  returnFocus?: React.RefObject<HTMLElement | null>;
  states: StateDTO[];
  onAdd: (name: string, fromKey: string, toKey: string) => Promise<string | null>;
}) {
  const [name, setName] = React.useState("");
  const [from, setFrom] = React.useState("");
  const [to, setTo] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const valid = name.trim() !== "" && from !== "" && to !== "";
  const options = (
    <SelectContent>
      {states.map((s) => (
        <SelectItem key={s.key} value={s.key}>
          {s.name}
        </SelectItem>
      ))}
    </SelectContent>
  );
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        onOpenChange(o);
        if (!o) setError(null);
      }}
    >
      <DialogContent className="sm:max-w-sm" onCloseAutoFocus={returnFocusTo(returnFocus)}>
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (!valid) return;
            setBusy(true);
            setError(null);
            const err = await onAdd(name.trim(), from, to);
            setBusy(false);
            if (err) setError(err);
            else {
              setName("");
              setFrom("");
              setTo("");
            }
          }}
          className="space-y-4"
        >
          <DialogHeader>
            <DialogTitle>Add transition</DialogTitle>
            <DialogDescription>A transition moves a record from one state to another.</DialogDescription>
          </DialogHeader>
          <Field label="Transition name" htmlFor="transition-name" error={error}>
            <Input id="transition-name" autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Submit" />
          </Field>
          <Field label="From state" htmlFor="transition-from">
            <Select value={from} onValueChange={setFrom}>
              <SelectTrigger id="transition-from" className="w-full">
                <SelectValue placeholder="Choose a state" />
              </SelectTrigger>
              {options}
            </Select>
          </Field>
          <Field label="To state" htmlFor="transition-to">
            <Select value={to} onValueChange={setTo}>
              <SelectTrigger id="transition-to" className="w-full">
                <SelectValue placeholder="Choose a state" />
              </SelectTrigger>
              {options}
            </Select>
          </Field>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy || !valid}>
              Add transition
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
