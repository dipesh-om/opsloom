"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import {
  PLATFORM_ROLES,
  PlatformUserDTOSchema,
  type PlatformMemberDTO,
  type PlatformMeDTO,
  type PlatformRole,
  type PlatformUserDTO,
} from "@wb/types";
import { Badge } from "@wb/ui/components/badge";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@wb/ui/components/table";
import { Field } from "@wb/ui/blocks/field";
import { usePlatform } from "@wb/core/platform/react";
import { errorMessage } from "@/lib/errors";
import { formatDateTime } from "@/lib/format";
import { ReasonConfirmDialog } from "./reason-confirm-dialog";
import { sectionTitleClass } from "@wb/ui/lib/typography";

const ROLE_LABEL: Record<PlatformRole, string> = { platform_owner: "Owner", platform_admin: "Admin", platform_viewer: "Viewer" };

type Dialog = { kind: "set"; userId: string; email: string; current: PlatformRole | null } | { kind: "remove"; member: PlatformMemberDTO };

export function MembersTable({ me, members }: { me: PlatformMeDTO; members: PlatformMemberDTO[] }) {
  const client = usePlatform();
  const router = useRouter();
  const canManage = me.permissions.includes("manage_platform_members");
  const [dialog, setDialog] = React.useState<Dialog | null>(null);
  const [role, setRole] = React.useState<PlatformRole>("platform_viewer");
  const [email, setEmail] = React.useState("");
  const [found, setFound] = React.useState<PlatformUserDTO | null>(null);
  const [lookupMsg, setLookupMsg] = React.useState<string | null>(null);

  function open(d: Dialog) {
    setRole(d.kind === "set" ? (d.current ?? "platform_viewer") : "platform_viewer");
    setDialog(d);
  }

  async function lookup(e: React.FormEvent) {
    e.preventDefault();
    setFound(null);
    setLookupMsg(null);
    try {
      const res = await client.get<unknown[]>("/v1/platform/users", { email: email.trim() });
      const u = res[0] ? PlatformUserDTOSchema.parse(res[0]) : null;
      setFound(u);
      if (!u) setLookupMsg("No user with that exact email.");
    } catch (err) {
      setLookupMsg(errorMessage(err));
    }
  }

  return (
    <div className="grid gap-6 p-3 sm:p-4">
      <Table scrollShadow containerProps={{ role: "region", tabIndex: 0, "aria-label": "Members, scrollable" }}>
        <TableHeader>
          <TableRow>
            <TableHead>Member</TableHead>
            <TableHead>Role</TableHead>
            <TableHead>Granted</TableHead>
            {canManage && <TableHead className="text-right">Actions</TableHead>}
          </TableRow>
        </TableHeader>
        <TableBody>
          {members.map((m) => (
            <TableRow key={m.userId} data-testid={`member-${m.email}`}>
              <TableCell>
                <div className="grid leading-tight">
                  <span className="font-medium">{m.fullName || m.email}</span>
                  <span className="text-xs text-muted-foreground">{m.email}</span>
                </div>
              </TableCell>
              <TableCell>
                <Badge variant="secondary">{ROLE_LABEL[m.role]}</Badge>
              </TableCell>
              <TableCell>{formatDateTime(m.grantedAt)}</TableCell>
              {canManage && (
                <TableCell className="text-right">
                  <Button variant="ghost" size="sm" onClick={() => open({ kind: "set", userId: m.userId, email: m.email, current: m.role })}>
                    Set role
                  </Button>
                  <Button variant="ghost" size="sm" onClick={() => open({ kind: "remove", member: m })}>
                    Remove
                  </Button>
                </TableCell>
              )}
            </TableRow>
          ))}
        </TableBody>
      </Table>

      {canManage && (
        <section aria-label="Add a platform member" className="grid max-w-md gap-2">
          <h2 className={sectionTitleClass}>Add a member</h2>
          <form onSubmit={lookup} className="flex gap-2">
            <Input aria-label="Exact email" type="email" placeholder="Exact email of an existing user" value={email} onChange={(e) => setEmail(e.target.value)} />
            <Button type="submit" variant="outline" disabled={!email.trim()}>
              Look up
            </Button>
          </form>
          {lookupMsg && <p className="text-sm text-muted-foreground">{lookupMsg}</p>}
          {found && (
            <div className="flex items-center justify-between gap-2 rounded-md border p-2 text-sm">
              <span>
                {found.fullName || found.email}
                <span className="text-muted-foreground"> {found.email}</span>
                {found.platformRole && <span className="text-muted-foreground"> (already {ROLE_LABEL[found.platformRole]})</span>}
              </span>
              <Button size="sm" onClick={() => open({ kind: "set", userId: found.userId, email: found.email, current: found.platformRole })}>
                {found.platformRole ? "Change role" : "Add"}
              </Button>
            </div>
          )}
        </section>
      )}

      <ReasonConfirmDialog
        open={dialog?.kind === "set"}
        onOpenChange={(o) => !o && setDialog(null)}
        title={dialog?.kind === "set" ? `Set role for ${dialog.email}` : "Set role"}
        confirmLabel="Save role"
        onConfirm={async ({ reason }) => {
          if (dialog?.kind !== "set") return;
          await client.put(`/v1/platform/members/${dialog.userId}`, { role, reason });
          toast.success("Role saved");
          setFound(null);
          router.refresh();
        }}
      >
        <Field label="Role" htmlFor="member-role">
          <Select value={role} onValueChange={(v) => setRole(v as PlatformRole)}>
            <SelectTrigger id="member-role" aria-label="Role">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {PLATFORM_ROLES.map((r) => (
                <SelectItem key={r} value={r}>
                  {ROLE_LABEL[r]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
      </ReasonConfirmDialog>
      <ReasonConfirmDialog
        open={dialog?.kind === "remove"}
        onOpenChange={(o) => !o && setDialog(null)}
        title={dialog?.kind === "remove" ? `Remove ${dialog.member.email}` : "Remove member"}
        description="They lose all access to the platform console."
        confirmLabel="Remove"
        destructive
        onConfirm={async ({ reason }) => {
          if (dialog?.kind !== "remove") return;
          await client.del(`/v1/platform/members/${dialog.member.userId}`, { reason });
          toast.success("Member removed");
          router.refresh();
        }}
      />
    </div>
  );
}
