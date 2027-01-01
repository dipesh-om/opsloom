"use client";

// Edit a member: base role (owner only), custom roles and typed attributes. PATCH sends only what changed. An unsaved
// draft is held per member above the dialog's unmount (X or Escape); Cancel discards it.
import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Loader2Icon } from "lucide-react";
import type { AttributeDefinitionDTO, MemberDTO, RoleDTO } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@wb/ui/components/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { Field } from "@wb/ui/blocks/field";
import { RolePicker } from "@wb/ui/blocks/role-picker";
import { UserAvatar } from "@wb/ui/blocks/user-avatar";
import { asPlatformError, describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { useWorkspace } from "@/lib/workspace";
import { Skeleton } from "@wb/ui/components/skeleton";
import { attributeErrorsFrom, attributeProblem, changedAttributeKeys, unknownAttributes } from "./attribute-values";
import { heldMember, memberKey } from "./held";
import { memberPatch, rebaseMember, savedMemberDraft, type MemberDraft } from "./member-draft";
import { grantableRoles, memberActions } from "./member-rules";
import { AttributeFields } from "./shared";
import { useLock } from "./use-lock";
import { tk } from "@wb/core/table-grid/keys";

export type DialogData = "loading" | "error" | "ready";

/** `member` is read fresh from the members query by the caller; the form is not shown until roles and attribute
 * definitions have loaded, so a draft is never seeded from an empty list. */
export function MemberDialog({ member, data, onClose, roles, defs }: { member: MemberDTO | null; data: DialogData; onClose: () => void; roles: RoleDTO[]; defs: AttributeDefinitionDTO[] }) {
  return (
    <Dialog open={!!member} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-md">
        {member && data === "ready" && <MemberForm key={member.userId} member={member} roles={roles} defs={defs} onClose={onClose} />}
        {member && data !== "ready" && (
          <>
            <DialogHeader>
              <DialogTitle>Edit member</DialogTitle>
              <DialogDescription>{data === "error" ? "Couldn't load roles and attributes. Close this and try again." : "Loading roles and attributes..."}</DialogDescription>
            </DialogHeader>
            {data === "loading" && <Skeleton className="h-24" data-testid="member-loading" />}
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

function MemberForm({ member, roles, defs, onClose }: { member: MemberDTO; roles: RoleDTO[]; defs: AttributeDefinitionDTO[]; onClose: () => void }) {
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const { wsId, me } = useWorkspace();
  const { busy, run } = useLock();
  const key = memberKey(wsId, member.userId);
  const actions = memberActions(me, member);
  const saved = React.useMemo(() => savedMemberDraft(member, defs), [member, defs]);
  // `base` is what the draft was seeded from; a refetched member re-seeds the fields the user has not touched.
  const [state, setState] = React.useState<{ base: MemberDraft; draft: MemberDraft }>(() => {
    const held = heldMember.get(key);
    return held ? { base: saved, draft: rebaseMember(held.base, held.draft, saved) } : { base: saved, draft: saved };
  });
  const { base, draft } = state;
  if (JSON.stringify(state.base) !== JSON.stringify(saved)) setState({ base: saved, draft: rebaseMember(state.base, state.draft, saved) }); // re-seed during render
  const [refused, setRefused] = React.useState<{ general?: string; roles?: string; attrs: Record<string, string> }>({ attrs: {} });
  const orphans = unknownAttributes(defs, member.attributes);

  const roleOptions = React.useMemo(
    () => grantableRoles(roles, me, saved.roleKeys).map((r) => ({ key: r.key, name: r.name, is_system: false, description: r.description })),
    [roles, me, saved.roleKeys],
  );
  const body = React.useMemo(() => memberPatch(defs, saved, base, draft, actions.editAdmin, roleOptions.map((r) => r.key)), [defs, saved, base, draft, actions.editAdmin, roleOptions]);
  const unsaved = Object.keys(body).length > 0;
  React.useEffect(() => heldMember.hold(key, unsaved, { base, draft }), [key, unsaved, base, draft]);

  const localErrors: Record<string, string> = {};
  const changedKeys = new Set(changedAttributeKeys(defs, base.attributes, draft.attributes)); // a stale saved value must not block other edits
  for (const d of defs) {
    if (!changedKeys.has(d.key)) continue;
    const v = draft.attributes[d.key];
    const problem = v === undefined || v === "" ? null : attributeProblem(d, v);
    if (problem) localErrors[d.key] = problem;
  }
  const attrErrors = { ...refused.attrs, ...localErrors };
  const invalid = Object.keys(localErrors).length > 0;

  const edit = (patch: Partial<MemberDraft>) => {
    setState((s) => ({ ...s, draft: { ...s.draft, ...patch } }));
    setRefused({ attrs: {} });
  };
  const save = () =>
    run(async () => {
      if (!unsaved || invalid) return;
      try {
        await platform.patch<MemberDTO>(`/v1/workspaces/${wsId}/members/${member.userId}`, body);
        heldMember.drop(key);
        toast.success("Member updated");
        void queryClient.invalidateQueries({ queryKey: tk.members(wsId) });
        onClose();
      } catch (e) {
        const err = asPlatformError(e);
        const title = describeError(e).title;
        if (err?.code === "bad_attributes") setRefused({ general: title, attrs: attributeErrorsFrom(err.details) });
        else if (err?.code === "not_grantable") setRefused({ roles: title, attrs: {} });
        else setRefused({ general: title, attrs: {} });
        void queryClient.invalidateQueries({ queryKey: tk.members(wsId) });
      }
    });

  return (
    <>
      <DialogHeader className="min-w-0">
        <DialogTitle>Edit member</DialogTitle>
        <DialogDescription asChild>
          <div className="flex items-center gap-2">
            <UserAvatar user={{ id: member.userId, full_name: member.fullName, email: member.email, avatar_url: member.avatarUrl }} size={20} />
            <span className="min-w-0 truncate">
              {member.fullName || member.email} · {member.email}
            </span>
          </div>
        </DialogDescription>
      </DialogHeader>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
        className="space-y-3"
        data-testid="member-form"
      >
        <fieldset disabled={busy} className="space-y-3">
          <Field label="Base role" help={actions.editAdmin ? undefined : "Only the owner can grant or revoke admin."}>
            <Select value={draft.role} disabled={!actions.editAdmin} onValueChange={(v) => edit({ role: v === "admin" ? "admin" : "member" })}>
              <SelectTrigger className="w-40" aria-label="Base role">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="admin">Admin</SelectItem>
                <SelectItem value="member">Member</SelectItem>
              </SelectContent>
            </Select>
          </Field>
          <Field label="Custom roles" error={refused.roles}>
            <RolePicker roles={roleOptions} value={draft.roleKeys} onChange={(v) => edit({ roleKeys: v ?? [] })} placeholder="None" />
          </Field>
          <div className="space-y-1">
            <p className="text-xs font-medium text-muted-foreground">Attributes</p>
            <AttributeFields
              idPrefix="member-attr"
              defs={defs}
              values={draft.attributes}
              errors={attrErrors}
              onChange={(k, v) => edit({ attributes: { ...draft.attributes, [k]: v } })}
            />
            {Object.keys(orphans).length > 0 && <p className="text-xs text-muted-foreground">Also set, without a definition: {Object.keys(orphans).join(", ")}. They are removed the next time you save attribute changes.</p>}
          </div>
        </fieldset>
        {refused.general && (
          <p role="alert" className="text-xs text-destructive" data-testid="member-error">
            {refused.general}
          </p>
        )}
        <DialogFooter>
          <Button
            type="button"
            variant="ghost"
            onClick={() => {
              heldMember.drop(key);
              onClose();
            }}
          >
            Cancel
          </Button>
          <Button type="submit" disabled={busy || !unsaved || invalid}>
            {busy && <Loader2Icon className="animate-spin" />}
            Save
          </Button>
        </DialogFooter>
      </form>
    </>
  );
}
