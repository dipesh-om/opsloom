"use client";

import { XIcon } from "lucide-react";
import type { MemberDTO, RoleDTO, ViewAsSubject } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { subjectParam } from "./view-as";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";

const NONE = "__none"; // Radix items cannot have an empty value

/** Role picker and member picker; choosing one sets the subject, "Stop previewing" clears it. Only navigation state. */
export function ViewAsBar({
  roles,
  members,
  subject,
  onChange,
}: {
  roles: RoleDTO[];
  members: MemberDTO[];
  subject: ViewAsSubject | null;
  onChange: (s: ViewAsSubject | null) => void;
}) {
  const current = subject ? subjectParam(subject) : "";
  // a subject from the URL whose role/member has not loaded (or is gone) still needs an item to show
  const roleValue = current.startsWith("role:") ? current : NONE;
  const memberValue = current.startsWith("user:") ? current : NONE;
  const roleMissing = roleValue !== NONE && !roles.some((r) => `role:${r.key}` === roleValue);
  const memberMissing = memberValue !== NONE && !members.some((m) => `user:${m.userId}` === memberValue);
  return (
    <div className="flex flex-wrap items-center gap-2" data-testid="view-as-bar">
      <div className="flex items-center gap-1 text-sm">
        <span className="text-muted-foreground">Role</span>
        <Select value={roleValue} onValueChange={(v) => onChange(v === NONE ? null : { roleKey: v.slice(5) })}>
          <SelectTrigger aria-label="View as role" className="max-w-[16rem] data-[size=default]:h-11 sm:data-[size=default]:h-8">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={NONE}>Choose a role…</SelectItem>
            {roleMissing && <SelectItem value={roleValue}>{roleValue.slice(5)}</SelectItem>}
            {roles.map((r) => (
              <SelectItem key={r.key} value={`role:${r.key}`}>
                {r.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="flex items-center gap-1 text-sm">
        <span className="text-muted-foreground">Member</span>
        <Select value={memberValue} onValueChange={(v) => onChange(v === NONE ? null : { userId: v.slice(5) })}>
          <SelectTrigger aria-label="View as member" className="max-w-[16rem] data-[size=default]:h-11 sm:data-[size=default]:h-8">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={NONE}>Choose a member…</SelectItem>
            {memberMissing && <SelectItem value={memberValue}>{memberValue.slice(5)}</SelectItem>}
            {members.map((m) => (
              <SelectItem key={m.userId} value={`user:${m.userId}`}>
                {m.fullName || m.email}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      {subject && (
        <Button type="button" variant="ghost" size="sm" onClick={() => onChange(null)}>
          <XIcon /> Stop previewing
        </Button>
      )}
    </div>
  );
}
