"use client";

import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { UserPlusIcon, UsersIcon } from "lucide-react";
import { PlatformHttpError, type AttributeDefinitionDTO, type CreateInvitationsRequest, type MemberDTO } from "@wb/types";
import { usePlatform } from "@wb/core/platform/react";
import { tk } from "@wb/core/table-grid";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { ErrorState } from "@wb/ui/blocks/error-state";
import { Button } from "@wb/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@wb/ui/components/dialog";
import { Input } from "@wb/ui/components/input";
import { Label } from "@wb/ui/components/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { Textarea } from "@wb/ui/components/textarea";
import { Skeleton } from "@wb/ui/components/skeleton";
import { useOps } from "@/components/ops-context";
import { allowedMemberValues, canOpenTeam, holds, visibleMembers, withAttribute } from "./team";

const NONE = "__none__";
const attrKey = (ws: string) => ["ws", ws, "attributes"] as const;

/** The server's own words for a refusal (`target_outside_team`, `value_outside_team`, `value_in_subtree` come with a plain-text message). */
const refusal = (e: unknown) => {
  if (!(e instanceof PlatformHttpError)) return "Something went wrong. Try again.";
  if (e.status === 403) return e.message || "You no longer have permission to change this member.";
  if (e.status === 422) return e.message || "Some of these values are not valid.";
  return e.message || "Something went wrong. Try again.";
};
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

const nameOf = (m: Pick<MemberDTO, "fullName" | "email">) => m.fullName || m.email;

function Badge({ children, tone = "muted" }: { children: React.ReactNode; tone?: "muted" | "success" | "warn" }) {
  const cls = tone === "success" ? "bg-success-subtle text-success-foreground" : tone === "warn" ? "bg-warning-subtle text-warning-foreground" : "bg-muted text-muted-foreground";
  return <span className={`inline-flex items-center rounded-sm px-1.5 text-xs leading-5 font-medium capitalize ${cls}`}>{children}</span>;
}

/** One Select per member-typed attribute; the options are already limited to what the caller may set. */
function MemberFields({
  defs,
  values,
  options,
  onChange,
  idPrefix,
}: {
  defs: AttributeDefinitionDTO[];
  values: Record<string, string>;
  options: (key: string) => MemberDTO[];
  onChange: (key: string, value: string | null) => void;
  idPrefix: string;
}) {
  return (
    <>
      {defs.map((d) => (
        <div key={d.key} className="flex flex-col gap-1.5">
          <Label id={`${idPrefix}-${d.key}`}>{d.label}</Label>
          <Select value={values[d.key] ?? NONE} onValueChange={(v) => onChange(d.key, v === NONE ? null : v)}>
            <SelectTrigger aria-labelledby={`${idPrefix}-${d.key}`} data-testid={`team-attr-${d.key}`} className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={NONE}>None</SelectItem>
              {options(d.key).map((m) => (
                <SelectItem key={m.userId} value={m.userId}>
                  {nameOf(m)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      ))}
    </>
  );
}

const asValues = (attrs: Record<string, unknown>, defs: AttributeDefinitionDTO[]) => {
  const out: Record<string, string> = {};
  for (const d of defs) if (typeof attrs[d.key] === "string") out[d.key] = attrs[d.key] as string;
  return out;
};

function EditDialog({ member, defs, members, caller, onClose }: { member: MemberDTO; defs: AttributeDefinitionDTO[]; members: MemberDTO[]; caller: { userId: string; admin: boolean }; onClose: () => void }) {
  const { workspaceId } = useOps();
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const [values, setValues] = React.useState(() => asValues(member.attributes, defs));
  const [error, setError] = React.useState<string | null>(null);
  const save = useMutation({
    mutationFn: async () => {
      let attributes: Record<string, unknown> = member.attributes;
      for (const d of defs) attributes = withAttribute({ attributes }, d.key, values[d.key] ?? null);
      // nothing edited: no request (the server replaces the whole object, so an unchanged save only risks overwriting a newer one)
      if (JSON.stringify(attributes) === JSON.stringify(member.attributes)) return;
      await platform.patch(`/v1/workspaces/${workspaceId}/members/${member.userId}`, { attributes });
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: tk.members(workspaceId) });
      onClose();
    },
    onError: (e) => setError(refusal(e)),
  });
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent data-testid="team-edit-dialog">
        <DialogHeader>
          <DialogTitle>{nameOf(member)}</DialogTitle>
          <DialogDescription>Who this person reports to. You can pick yourself or someone on your team.</DialogDescription>
        </DialogHeader>
        <MemberFields
          idPrefix="edit"
          defs={defs}
          values={values}
          options={(key) => allowedMemberValues(members, caller, key, member.userId)}
          onChange={(k, v) => {
            setError(null);
            setValues((cur) => {
              const next = { ...cur };
              if (v === null) delete next[k];
              else next[k] = v;
              return next;
            });
          }}
        />
        {error && (
          <p role="alert" data-testid="team-error" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={() => save.mutate()} disabled={save.isPending} data-testid="team-save">
            {save.isPending ? "Saving…" : "Save"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function InviteDialog({ defs, members, caller, onClose }: { defs: AttributeDefinitionDTO[]; members: MemberDTO[]; caller: { userId: string; admin: boolean }; onClose: () => void }) {
  const { workspaceId } = useOps();
  const platform = usePlatform();
  const [emails, setEmails] = React.useState("");
  const [values, setValues] = React.useState<Record<string, string>>({});
  const [error, setError] = React.useState<string | null>(null);
  const [sent, setSent] = React.useState<number | null>(null);
  const list = emails.split(/[\s,;]+/).filter(Boolean);
  const send = useMutation({
    mutationFn: () => {
      const body: CreateInvitationsRequest = { emails: list, phones: [], role: "member", roleKeys: [], attributes: { ...values } };
      return platform.post<unknown[]>(`/v1/workspaces/${workspaceId}/invitations`, body);
    },
    onSuccess: (out) => setSent(out.length),
    onError: (e) => setError(refusal(e)),
  });
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent data-testid="team-invite-dialog">
        <DialogHeader>
          <DialogTitle>Invite people</DialogTitle>
          <DialogDescription>They join as members. Roles are managed in the builder.</DialogDescription>
        </DialogHeader>
        {sent !== null ? (
          <p role="status" data-testid="team-invited">
            {sent === 1 ? "Invitation sent." : `${sent} invitations sent.`}
          </p>
        ) : (
          <>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="team-invite-emails">Emails</Label>
              <Textarea id="team-invite-emails" value={emails} onChange={(e) => { setEmails(e.target.value); setError(null); }} placeholder="one@example.com, two@example.com" />
            </div>
            <MemberFields
              idPrefix="invite"
              defs={defs}
              values={values}
              options={(key) => allowedMemberValues(members, caller, key, null)}
              onChange={(k, v) => {
                setError(null);
                setValues((cur) => {
                  const next = { ...cur };
                  if (v === null) delete next[k];
                  else next[k] = v;
                  return next;
                });
              }}
            />
            {error && (
              <p role="alert" data-testid="team-error" className="text-sm text-destructive">
                {error}
              </p>
            )}
          </>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {sent !== null ? "Close" : "Cancel"}
          </Button>
          {sent === null && (
            <Button onClick={() => send.mutate()} disabled={send.isPending || list.length === 0} data-testid="team-send">
              {send.isPending ? "Sending…" : "Send invitation"}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Team: the caller's reporting line (everyone, for owners and admins), with member attributes editable inside it. */
export function TeamPage() {
  const { workspaceName, role, permissions } = useOps();
  if (!canOpenTeam({ role, permissions })) {
    return (
      <>
        <PageHeader crumbs={[{ label: workspaceName }, { label: "Team" }]} />
        <EmptyState icon={<UsersIcon />} title="You don't have access to Team" description="Ask a workspace admin for permission to manage or invite members." className="m-4" />
      </>
    );
  }
  return <TeamScreen />;
}

function TeamScreen() {
  const { workspaceId, workspaceName, userId, role, permissions } = useOps();
  const platform = usePlatform();
  const me = { role, permissions };
  const canEdit = holds(me, "manage_members");
  const canInvite = holds(me, "invite_members");
  const caller = { userId, admin: role === "owner" || role === "admin" };
  const members = useQuery({ queryKey: tk.members(workspaceId), queryFn: () => platform.get<MemberDTO[]>(`/v1/workspaces/${workspaceId}/members`) });
  const attrs = useQuery({ queryKey: attrKey(workspaceId), queryFn: () => platform.get<AttributeDefinitionDTO[]>(`/v1/workspaces/${workspaceId}/attributes`) });
  const [search, setSearch] = React.useState("");
  const [editing, setEditing] = React.useState<MemberDTO | null>(null);
  const [inviting, setInviting] = React.useState(false);

  const defs = (attrs.data ?? []).filter((d) => d.type === "member");
  const teamKey = (defs.find((d) => d.key === "reports_to") ?? defs[0])?.key ?? null;
  const all = members.data ?? [];
  const byId = new Map(all.map((m) => [m.userId.toLowerCase(), m]));
  const needle = search.trim().toLowerCase();
  const rows = visibleMembers(all, caller, teamKey).filter((m) => needle === "" || nameOf(m).toLowerCase().includes(needle) || m.email.toLowerCase().includes(needle));
  const loading = members.isPending || attrs.isPending;
  const denied = [members.error, attrs.error].some((e) => e instanceof PlatformHttpError && e.status === 403);

  return (
    <>
      <PageHeader
        crumbs={[{ label: workspaceName }, { label: "Team" }]}
        actions={
          canInvite && (
            <Button size="sm" onClick={() => setInviting(true)} disabled={loading || members.isError || attrs.isError} data-testid="team-invite">
              <UserPlusIcon /> Invite
            </Button>
          )
        }
      />
      <main className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto p-4">
        <h1 className="text-lg font-semibold">Team</h1>
        <div className="max-w-sm">
          <Label htmlFor="team-search" className="sr-only">
            Search people
          </Label>
          <Input id="team-search" type="search" placeholder="Search people" value={search} onChange={(e) => setSearch(e.target.value)} />
        </div>
        <p role="status" className="sr-only">{loading ? "" : `${rows.length} ${rows.length === 1 ? "person" : "people"}`}</p>
        {loading ? (
          <div className="flex flex-col gap-2" aria-busy="true">
            {[0, 1, 2].map((i) => <Skeleton key={i} className="h-14 w-full" />)}
          </div>
        ) : denied ? (
          <EmptyState icon={<UsersIcon />} title="You don't have access to Team" description="Ask a workspace admin for permission to manage or invite members." />
        ) : members.isError || attrs.isError ? (
          <ErrorState title="Couldn't load your team" onRetry={() => { void members.refetch(); void attrs.refetch(); }} />
        ) : rows.length === 0 ? (
          <EmptyState icon={<UsersIcon />} title="Nobody here yet" description={search ? "No one matches your search." : "People who report to you will appear here."} />
        ) : (
          <ul className="flex flex-col divide-y rounded-md border" data-testid="team-list">
            {rows.map((m) => (
              <li key={m.userId} data-testid="team-row" data-member={m.email} className="flex flex-wrap items-center gap-x-4 gap-y-2 p-3">
                <div className="min-w-0 flex-1 basis-48">
                  <p className="truncate text-sm font-medium">{nameOf(m)}{same(m.userId, userId) && <span className="text-muted-foreground"> (you)</span>}</p>
                  <p className="truncate text-xs text-muted-foreground">{m.email}</p>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge>{m.role}</Badge>
                  {m.roleKeys.map((k) => <Badge key={k}>{k}</Badge>)}
                  <Badge tone={m.status === "active" ? "success" : "warn"}>{m.status}</Badge>
                </div>
                <dl className="flex flex-wrap gap-x-4 text-xs text-muted-foreground">
                  {defs.map((d) => {
                    const v = m.attributes[d.key];
                    const target = typeof v === "string" ? byId.get(v.toLowerCase()) : undefined;
                    return (
                      <div key={d.key} className="flex gap-1">
                        <dt>{d.label}:</dt>
                        <dd data-testid={`team-value-${d.key}`}>{target ? nameOf(target) : typeof v === "string" ? "Unknown member" : "—"}</dd>
                      </div>
                    );
                  })}
                </dl>
                {canEdit && defs.length > 0 && !same(m.userId, userId) && m.role === "member" && (
                  <Button size="sm" variant="outline" onClick={() => setEditing(m)} aria-label={`Edit ${nameOf(m)}`} data-testid="team-edit">
                    Edit
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
        {!loading && defs.length === 0 && !attrs.isError && (
          <p className="text-xs text-muted-foreground">This workspace has no member attribute (such as “reports to”), so everyone is shown only to admins.</p>
        )}
      </main>
      {editing && <EditDialog key={editing.userId} member={editing} defs={defs} members={all} caller={caller} onClose={() => setEditing(null)} />}
      {inviting && <InviteDialog defs={defs} members={all} caller={caller} onClose={() => setInviting(false)} />}
    </>
  );
}
