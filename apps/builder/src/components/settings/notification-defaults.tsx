"use client";

// Per-role defaults: whether members holding a role receive a purpose on a channel. No rule means yes. A rule is a
// switch; removing it returns to the default. Security purposes (codes, sign-in, password reset) cannot be switched off.
import * as React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { BellOffIcon, Trash2Icon } from "lucide-react";
import { toast } from "sonner";
import { TemplateChannelEnum, type NotificationPreference, type RoleDTO, type TemplateChannel } from "@wb/types";
import { useRoles } from "@wb/core/table-grid/use-table-query";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { Skeleton } from "@wb/ui/components/skeleton";
import { Switch } from "@wb/ui/components/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@wb/ui/components/table";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { Field } from "@wb/ui/blocks/field";
import { IconButton } from "@wb/ui/blocks/icon-button";
import { describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import { addPurposeError, CHANNEL_LABEL, ruleKey } from "./notifications-view";
import { useLock } from "./use-lock";

const BASE_ROLES = [
  { key: "owner", name: "Owner" },
  { key: "admin", name: "Admin" },
  { key: "member", name: "Member" },
];

export function NotificationDefaults() {
  const platform = usePlatform();
  const { wsId } = useWorkspace();
  const queryClient = useQueryClient();
  const { busy, run } = useLock();
  const prefs = useQuery({ queryKey: qk.notificationPreferences(wsId), queryFn: () => platform.get<NotificationPreference[]>(`/v1/workspaces/${wsId}/notification-preferences`) });
  const roles = useRoles(wsId);
  const roleOptions = [...BASE_ROLES, ...(roles.data ?? []).filter((r: RoleDTO) => !BASE_ROLES.some((b) => b.key === r.key)).map((r: RoleDTO) => ({ key: r.key, name: r.name }))];
  const roleName = (key: string) => roleOptions.find((r) => r.key === key)?.name ?? key;

  const [role, setRole] = React.useState("member");
  const [purpose, setPurpose] = React.useState("");
  const [channel, setChannel] = React.useState<TemplateChannel>("email");
  const [shown, setShown] = React.useState(false);
  const problem = addPurposeError(purpose.trim(), prefs.data ?? []);

  const put = (entry: NotificationPreference | (Omit<NotificationPreference, "enabled"> & { enabled: null })) =>
    run(async () => {
      try {
        const next = await platform.put<NotificationPreference[]>(`/v1/workspaces/${wsId}/notification-preferences`, { preferences: [entry] });
        queryClient.setQueryData(qk.notificationPreferences(wsId), next);
        return true;
      } catch (e) {
        toast.error(describeError(e).title);
        void queryClient.invalidateQueries({ queryKey: qk.notificationPreferences(wsId) });
        return false;
      }
    });

  const rows = [...(prefs.data ?? [])].sort((a, b) => ruleKey(a).localeCompare(ruleKey(b)));
  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    setShown(true);
    if (problem) return;
    if (await put({ roleKey: role, purpose: purpose.trim(), channel, enabled: false })) {
      setPurpose("");
      setShown(false);
    }
  };

  return (
    <div className="max-w-2xl space-y-4 p-4">
      <p className="text-sm text-muted-foreground">
        By default everyone receives every message. Switch a purpose off for a role to skip it. A person is skipped only when every role they hold has it switched off. Security messages are always sent. Members can also switch messages off for themselves (Notification preferences in the ops app); that only narrows these defaults, and a member cannot switch on what a role default switches off.
      </p>
      <form className="grid items-start gap-3 sm:grid-cols-[1fr_1fr_8rem_auto]" noValidate onSubmit={(e) => void add(e)}>
        <Field label="Role" htmlFor="pref-role">
          <Select value={role} onValueChange={setRole} disabled={busy}>
            <SelectTrigger id="pref-role" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {roleOptions.map((r) => (
                <SelectItem key={r.key} value={r.key}>
                  {r.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        <Field label="Purpose" error={shown ? (problem ?? undefined) : undefined}>
          <Input value={purpose} onChange={(e) => setPurpose(e.target.value)} placeholder="order_update" disabled={busy} data-testid="pref-purpose" />
        </Field>
        <Field label="Channel" htmlFor="pref-channel">
          <Select value={channel} onValueChange={(v) => setChannel(v as TemplateChannel)} disabled={busy}>
            <SelectTrigger id="pref-channel" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {TemplateChannelEnum.options.map((c) => (
                <SelectItem key={c} value={c}>
                  {CHANNEL_LABEL[c]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        <Button type="submit" size="sm" className="sm:mt-[22px]" disabled={busy}>
          Switch off
        </Button>
      </form>
      {prefs.isPending ? (
        <Skeleton className="h-16 w-full" />
      ) : prefs.isError ? (
        <EmptyState icon={<BellOffIcon />} title="Couldn't load the defaults" description={describeError(prefs.error).title} />
      ) : rows.length === 0 ? (
        <EmptyState icon={<BellOffIcon />} title="Nothing switched off" description="Every role receives every message." />
      ) : (
        <div className="rounded-md border">
          <Table data-testid="pref-table" containerProps={{ role: "region", tabIndex: 0, "aria-label": "Role defaults", className: "focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none" }}>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead className="pl-3">Role</TableHead>
                <TableHead>Purpose</TableHead>
                <TableHead>Channel</TableHead>
                <TableHead>Receives</TableHead>
                <TableHead className="w-0" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((p) => (
                <TableRow key={ruleKey(p)} data-testid="pref-row">
                  <TableCell className="py-1.5 pl-3 text-sm">{roleName(p.roleKey)}</TableCell>
                  <TableCell className="py-1.5 text-sm">{p.purpose}</TableCell>
                  <TableCell className="py-1.5 text-sm">{CHANNEL_LABEL[p.channel]}</TableCell>
                  <TableCell className="py-1.5">
                    <Switch aria-label={`${roleName(p.roleKey)} receives ${p.purpose} by ${CHANNEL_LABEL[p.channel]}`} checked={p.enabled} disabled={busy} onCheckedChange={(v) => void put({ ...p, enabled: v })} />
                  </TableCell>
                  <TableCell className="py-1.5 pr-3">
                    <IconButton label={`Remove the rule for ${roleName(p.roleKey)}, ${p.purpose}, ${CHANNEL_LABEL[p.channel]}`} tooltip="Remove (back to the default: receives)" icon={<Trash2Icon />} size="icon-sm" disabled={busy} onClick={() => void put({ roleKey: p.roleKey, purpose: p.purpose, channel: p.channel, enabled: null })} />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  );
}
