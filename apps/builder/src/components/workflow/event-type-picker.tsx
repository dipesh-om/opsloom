"use client";

import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { EventTypeDTO, EventTypeInput } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import { useEventTypes } from "./data";

/** An event type key: no spaces, at most 64 characters (D refuses duplicates with `duplicate_key`). */
export function eventTypeKeyError(key: string): string | null {
  const k = key.trim();
  if (k === "") return "Enter a key, for example vendor.onboarded";
  if (/\s/.test(k)) return "No spaces in the key";
  return k.length > 64 ? "At most 64 characters" : null;
}

/**
 * Picks one of the workspace's event types (by key), or makes a new one inline (needs `design_workflows`; the payload
 * schema starts empty, meaning any payload). The picked key is what `config.eventType` stores.
 */
export function EventTypePicker({ value, onChange, disabled, label = "Event type" }: { value: string; onChange: (key: string) => void; disabled?: boolean; label?: string }) {
  const types = useEventTypes();
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const { wsId, canEdit } = useWorkspace();
  const [adding, setAdding] = React.useState(false);
  const [key, setKey] = React.useState("");
  const [name, setName] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const list = types.data ?? [];

  async function create() {
    const bad = eventTypeKeyError(key);
    if (bad) return setError(bad);
    setBusy(true);
    setError(null);
    try {
      const input: EventTypeInput = { key: key.trim(), name: name.trim() || key.trim(), payloadSchema: null };
      const made = await platform.post<EventTypeDTO>(`/v1/workspaces/${wsId}/event-types`, input);
      await queryClient.invalidateQueries({ queryKey: qk.eventTypes(wsId) });
      onChange(made.key);
      setAdding(false);
      setKey("");
      setName("");
    } catch (e) {
      const d = describeError(e);
      setError(d.title);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-1.5" data-testid="event-type-picker">
      <Select value={value} disabled={disabled} onValueChange={onChange}>
        <SelectTrigger className="w-full" aria-label={label}>
          <SelectValue placeholder={types.isPending ? "Loading…" : "Pick an event type"} />
        </SelectTrigger>
        <SelectContent>
          {list.map((t) => (
            <SelectItem key={t.id} value={t.key}>
              {t.name === t.key ? t.key : `${t.name} (${t.key})`}
            </SelectItem>
          ))}
          {value !== "" && !list.some((t) => t.key === value) && <SelectItem value={value}>{value} (unknown)</SelectItem>}
        </SelectContent>
      </Select>
      {types.isError && <p className="text-xs text-destructive">Could not load the event types.</p>}
      {canEdit("design_workflows") && !disabled && (
        <>
          {!adding ? (
            <Button type="button" size="xs" variant="ghost" className="text-primary" onClick={() => setAdding(true)}>
              New event type
            </Button>
          ) : (
            <div className="space-y-1.5 rounded-md border bg-muted/20 p-2">
              <Input aria-label={`${label} new key`} className="h-8 font-mono text-xs" placeholder="key, e.g. vendor.onboarded" value={key} onChange={(e) => setKey(e.target.value)} />
              <Input aria-label={`${label} new name`} className="h-8 text-xs" placeholder="name (optional)" value={name} onChange={(e) => setName(e.target.value)} />
              {error && (
                <p role="alert" className="text-xs text-destructive">
                  {error}
                </p>
              )}
              <div className="flex gap-1.5">
                <Button type="button" size="xs" disabled={busy} onClick={() => void create()}>
                  Create event type
                </Button>
                <Button type="button" size="xs" variant="ghost" disabled={busy} onClick={() => setAdding(false)}>
                  Cancel
                </Button>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
