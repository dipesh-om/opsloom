"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import type { PlatformWorkspaceDetailDTO, UpdateWorkspaceQuotasRequest } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { Field } from "@wb/ui/blocks/field";
import { usePlatform } from "@wb/core/platform/react";
import { formatCount } from "@/lib/format";
import { ReasonConfirmDialog } from "./reason-confirm-dialog";

type Key = "rowsPerDay" | "maxSyncs" | "runsPerHour";
const FIELDS: { key: Key; label: string; max: number; used: (w: PlatformWorkspaceDetailDTO) => number }[] = [
  { key: "rowsPerDay", label: "Rows per day", max: 100_000_000, used: (w) => w.usage.rowsToday },
  { key: "maxSyncs", label: "Max syncs", max: 10_000, used: (w) => w.usage.syncs },
  { key: "runsPerHour", label: "Runs per hour", max: 1_000_000, used: (w) => w.usage.runsLastHour },
];

/** The three workspace quotas (0 = unlimited) with current usage. Editable only when `canEdit`; saving asks for a reason. */
export function QuotasForm({ ws, canEdit }: { ws: PlatformWorkspaceDetailDTO; canEdit: boolean }) {
  const client = usePlatform();
  const router = useRouter();
  const [values, setValues] = React.useState<Record<Key, string>>({
    rowsPerDay: String(ws.quotas.rowsPerDay),
    maxSyncs: String(ws.quotas.maxSyncs),
    runsPerHour: String(ws.quotas.runsPerHour),
  });
  const [open, setOpen] = React.useState(false);
  // resync when the server's quotas change (after a save, a refresh or another admin's edit): adjust state while rendering
  const serverKey = `${ws.quotas.rowsPerDay}/${ws.quotas.maxSyncs}/${ws.quotas.runsPerHour}`;
  const [seenKey, setSeenKey] = React.useState(serverKey);
  if (seenKey !== serverKey) {
    setSeenKey(serverKey);
    setValues({
      rowsPerDay: String(ws.quotas.rowsPerDay),
      maxSyncs: String(ws.quotas.maxSyncs),
      runsPerHour: String(ws.quotas.runsPerHour),
    });
  }

  const parsed = FIELDS.map((f) => ({ f, n: Number(values[f.key]) }));
  const valid = parsed.every(({ f, n }) => values[f.key].trim() !== "" && Number.isInteger(n) && n >= 0 && n <= f.max);
  const changed: Partial<Record<Key, number>> = {};
  for (const { f, n } of parsed) if (n !== ws.quotas[f.key]) changed[f.key] = n;
  const dirty = Object.keys(changed).length > 0;

  return (
    <form
      className="grid max-w-xl gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (valid && dirty) setOpen(true);
      }}
    >
      {FIELDS.map((f) => (
        <Field
          key={f.key}
          label={f.label}
          htmlFor={`quota-${f.key}`}
          help={`Used now: ${formatCount(f.used(ws))}. 0 means unlimited.`}
        >
          <Input
            id={`quota-${f.key}`}
            type="number"
            min={0}
            max={f.max}
            disabled={!canEdit}
            value={values[f.key]}
            onChange={(e) => setValues((v) => ({ ...v, [f.key]: e.target.value }))}
          />
        </Field>
      ))}
      {canEdit && (
        <div>
          <Button type="submit" disabled={!valid || !dirty}>
            Save quotas
          </Button>
        </div>
      )}
      <ReasonConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title="Change quotas"
        description={`Applies to ${ws.slug} right away.`}
        confirmLabel="Save quotas"
        onConfirm={async ({ reason }) => {
          const body: UpdateWorkspaceQuotasRequest = { ...changed, reason };
          await client.put(`/v1/platform/workspaces/${ws.id}/quotas`, body);
          toast.success("Quotas saved");
          router.refresh();
        }}
      />
    </form>
  );
}
