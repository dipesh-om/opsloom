"use client";

import * as React from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { PlusIcon, RadioTowerIcon } from "lucide-react";
import { toast } from "sonner";
import type { EventTypeDTO, EventTypeInput } from "@wb/types";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { Field } from "@wb/ui/blocks/field";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { Skeleton } from "@wb/ui/components/skeleton";
import { asPlatformError, describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import { eventTypeKeyError } from "../workflow/event-type-picker";
import { useEventTypes } from "../workflow/data";
import { ReadOnlyJson } from "../runs/read-only-json";
import { ErrorState } from "@wb/ui/blocks/error-state";

/**
 * The workspace's event types (named contracts between workflows). Any member reads them; adding one needs
 * design_workflows. There is no update or delete endpoint yet (02 §3: GET/POST only), so the list is read-only.
 */
export function EventTypesTab() {
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const { wsId, can } = useWorkspace();
  const canAdd = can("design_workflows");
  const types = useEventTypes();
  const [key, setKey] = React.useState("");
  const [name, setName] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);

  const create = useMutation({
    mutationFn: (input: EventTypeInput) => platform.post<EventTypeDTO>(`/v1/workspaces/${wsId}/event-types`, input),
    onSuccess: async () => {
      toast.success("Event type added");
      setKey("");
      setName("");
      await queryClient.invalidateQueries({ queryKey: qk.eventTypes(wsId) });
    },
    onError: (e) => setError(asPlatformError(e)?.code === "duplicate_key" ? "An event type with this key already exists" : describeError(e).title),
  });

  function submit(e: React.FormEvent) {
    e.preventDefault();
    const bad = eventTypeKeyError(key);
    if (bad) return setError(bad);
    setError(null);
    create.mutate({ key: key.trim(), name: name.trim() || key.trim(), payloadSchema: null });
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <p className="text-sm text-muted-foreground">Named contracts between workflows. Emitters publish them; event initiators subscribe and start or signal runs.</p>
        {canAdd && (
          <form onSubmit={submit} className="flex items-start gap-1.5" aria-label="Add an event type">
            <Field error={error}>
              <div className="flex gap-1.5">
                <Input aria-label="Event type key" className="h-7 w-52 font-mono text-xs md:text-xs" placeholder="order.shipped" value={key} onChange={(e) => setKey(e.target.value)} />
                <Input aria-label="Event type name" className="h-7 w-40 text-xs md:text-xs" placeholder="Name (optional)" value={name} onChange={(e) => setName(e.target.value)} />
              </div>
            </Field>
            <Button size="sm" type="submit" disabled={create.isPending || !key.trim()}>
              <PlusIcon />
              Add
            </Button>
          </form>
        )}
      </div>
      {types.isPending ? (
        <Skeleton className="h-32 w-full" />
      ) : types.isError ? (
        <ErrorState title="Couldn&apos;t load event types" description={describeError(types.error).title} onRetry={() => void types.refetch()} retrying={types.isRefetching} />
      ) : types.data.length === 0 ? (
        <EmptyState icon={<RadioTowerIcon />} title="No event types yet" description={canAdd ? "Add one, then publish it from an emitter." : "Ask someone who designs workflows to add one."} />
      ) : (
        <div className="divide-y rounded-md border">
          {types.data.map((t) => (
            <div key={t.id} className="grid gap-3 p-3 md:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]" data-testid="event-type">
              <div>
                <code className="text-sm font-semibold">{t.key}</code>
                {t.name !== t.key && <p className="text-xs text-muted-foreground">{t.name}</p>}
              </div>
              <Field label="Payload schema" htmlFor={`et-${t.id}`}>
                <ReadOnlyJson id={`et-${t.id}`} value={t.payloadSchema} rows={3} />
              </Field>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
