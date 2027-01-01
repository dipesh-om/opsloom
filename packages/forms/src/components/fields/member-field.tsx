"use client";

import { UserAvatar } from "@wb/ui/blocks/user-avatar";
import { dash, readCls } from "./shared";
import { Combobox } from "@wb/ui/blocks/combobox";
import { fieldRules } from "../../logic/types";
import type { FieldWidgetProps, MemberOption } from "../types";

function MemberChip({ member, userId }: { member?: MemberOption; userId: string }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <UserAvatar size={18} user={{ id: userId, full_name: member?.name ?? null, email: member?.email ?? null, avatar_url: member?.avatar_url ?? null }} />
      <span className="truncate">{member?.name ?? userId}</span>
    </span>
  );
}

/** member: one user id, or an array when rules.multiple. rules.roles filters the pool by role key. */
export function MemberField({ field, value, onChange, error, mode, members, required, describedBy, id }: FieldWidgetProps) {
  const roles = fieldRules(field).roles;
  const pool =
    roles && roles.length > 0
      ? members.filter((m) => roles.includes(m.role) || (m.roles ?? []).some((r) => roles.includes(r)))
      : members;
  const multiple = fieldRules(field).multiple === true;
  const ids = multiple ? (Array.isArray(value) ? (value as string[]) : []) : typeof value === "string" && value ? [value] : [];
  const byId = new Map(members.map((m) => [m.user_id, m]));

  if (mode === "read") {
    if (ids.length === 0) return <p className={readCls}>{dash(null)}</p>;
    return (
      <div className="flex min-h-8 flex-wrap items-center gap-x-3 gap-y-1 py-1 text-sm">
        {ids.map((uid) => (
          <MemberChip key={uid} userId={uid} member={byId.get(uid)} />
        ))}
      </div>
    );
  }

  return (
    <Combobox
      id={id}
      multiple={multiple}
      invalid={!!error}
      aria-describedby={describedBy}
      aria-required={required || undefined}
      disabled={field.read_only}
      placeholder={field.placeholder ?? (multiple ? "Pick people…" : "Pick a person…")}
      searchPlaceholder="Search people…"
      options={pool.map((m) => ({
        key: m.user_id,
        label: m.name,
        keywords: m.email ? [m.email] : undefined,
        icon: <UserAvatar size={18} user={{ id: m.user_id, full_name: m.name, email: m.email ?? null, avatar_url: m.avatar_url ?? null }} />,
      }))}
      selected={ids}
      onClear={() => onChange(multiple ? [] : null)}
      onToggle={(uid) => {
        if (!multiple) return onChange(ids[0] === uid ? null : uid);
        onChange(ids.includes(uid) ? ids.filter((x) => x !== uid) : [...ids, uid]);
      }}
      renderValue={() => ids.map((uid) => <MemberChip key={uid} userId={uid} member={byId.get(uid)} />)}
    />
  );
}
