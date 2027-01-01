"use client";

// Pieces shared by the settings pages: the page tabs, typed attribute inputs, role and status badges. Everything that
// came over the wire (names, emails, labels, attribute values) is rendered as React text.
import * as React from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { LockIcon } from "lucide-react";
import type { AttributeDefinitionDTO, MemberStatus, RoleDTO } from "@wb/types";
import { cn } from "@wb/ui/lib/utils";
import { Badge } from "@wb/ui/components/badge";
import { Checkbox } from "@wb/ui/components/checkbox";
import { Input } from "@wb/ui/components/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { Field } from "@wb/ui/blocks/field";
import { settingsPages, type SettingsPage } from "@/lib/nav";
import { useWorkspace } from "@/lib/workspace";
import { displayAttribute, type AttributeValues } from "./attribute-values";
import { RowPicker } from "./row-picker";
import { useAttributeLabels } from "./use-row-labels";

export const PAGE_LABEL: Record<SettingsPage, string> = {
  workspace: "Workspace",
  branding: "Branding",
  members: "Members",
  invitations: "Invitations",
  roles: "Roles",
  attributes: "Attributes",
  access: "Access overview",
  audit: "Audit log",
  "platform-access": "Platform access",
  "api-keys": "API keys",
  notifications: "Notifications",
  email: "Email",
};

/** The settings pages the caller can open, as tabs under the page header. From `lg` (1024) the side menu in the settings layout replaces them. */
export function SettingsTabs() {
  const { me, base } = useWorkspace();
  const path = usePathname();
  return (
    <nav aria-label="Settings" data-testid="settings-tabs" className="flex shrink-0 gap-1 overflow-x-auto border-b px-4 lg:hidden">
      {settingsPages(me).map((page) => {
        const href = `${base}/settings/${page}`;
        const active = path === href || path.startsWith(`${href}/`);
        return (
          <Link
            key={page}
            href={href}
            aria-current={active ? "page" : undefined}
            className={cn("-mb-px border-b-2 px-2.5 py-2 text-xs whitespace-nowrap", active ? "border-foreground font-medium" : "border-transparent text-muted-foreground hover:text-foreground")}
          >
            {PAGE_LABEL[page]}
          </Link>
        );
      })}
    </nav>
  );
}

export function ReadOnlyBanner({ children }: { children: React.ReactNode }) {
  return <div className="flex items-center gap-2 border-b bg-muted/50 px-4 py-1.5 text-xs text-muted-foreground">{children}</div>;
}

export function NoAccess({ what, needs }: { what: string; needs: string }) {
  return <EmptyState className="py-24" icon={<LockIcon />} title={`You can't open ${what}`} description={`This needs the ${needs} permission. Ask a workspace admin.`} />;
}

const BASE_ROLE_STYLE: Record<string, string> = {
  owner: "bg-violet-100 text-violet-800 dark:bg-violet-950 dark:text-violet-300",
  admin: "bg-sky-100 text-sky-800 dark:bg-sky-950 dark:text-sky-300",
  member: "bg-muted text-muted-foreground",
};

export function BaseRoleBadge({ role }: { role: string }) {
  return (
    <Badge variant="outline" className={cn("border-transparent capitalize", BASE_ROLE_STYLE[role])}>
      {role}
    </Badge>
  );
}

/** Custom role badges by key (a key with no role, e.g. one deleted meanwhile, shows the raw key). */
export function RoleBadges({ keys, roles }: { keys: readonly string[]; roles: readonly RoleDTO[] | undefined }) {
  if (keys.length === 0) return <span className="text-muted-foreground">-</span>;
  const byKey = new Map((roles ?? []).map((r) => [r.key, r]));
  return (
    <span className="flex flex-wrap gap-1">
      {keys.map((k) => (
        <Badge key={k} variant="secondary" className="rounded-sm px-1.5 font-normal" title={k}>
          {byKey.get(k)?.name ?? k}
        </Badge>
      ))}
    </span>
  );
}

export function StatusDot({ status }: { status: MemberStatus }) {
  return status === "active" ? (
    <span className="inline-flex items-center gap-1.5 text-xs">
      <span className="size-1.5 rounded-full bg-success" /> Active
    </span>
  ) : (
    <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
      <span className="size-1.5 rounded-full bg-muted-foreground" /> Suspended
    </span>
  );
}

/** Attribute chips (`Hub: Bengaluru`) using the definitions' labels and option labels. Until the definitions are known no value is printed (a raw value could be a row id). */
export function AttributeChips({ attributes, defs, defsFailed = false }: { attributes: AttributeValues; defs: readonly AttributeDefinitionDTO[] | undefined; defsFailed?: boolean }) {
  const entries = Object.entries(attributes);
  const labels = useAttributeLabels(defs, [attributes]);
  if (entries.length === 0) return <span className="text-muted-foreground">-</span>;
  return (
    <span className="flex flex-wrap gap-1">
      {entries.map(([k, v]) => {
        const def = defs?.find((d) => d.key === k);
        return (
          <span key={k} className="rounded-sm bg-muted px-1.5 py-px text-[11px] text-muted-foreground" title={k}>
            {def?.label ?? k}: <span className="text-foreground">{displayAttribute(defs, defsFailed, k, v, labels[k])}</span>
          </span>
        );
      })}
    </span>
  );
}

const UNSET = "__unset__";

/** One typed input per attribute definition. An empty input is an unset attribute (it is left out of the payload). */
export function AttributeFields({
  defs,
  values,
  onChange,
  errors = {},
  disabled,
  idPrefix,
}: {
  defs: readonly AttributeDefinitionDTO[];
  values: AttributeValues;
  onChange: (key: string, value: unknown) => void;
  errors?: Record<string, string | null | undefined>;
  disabled?: boolean;
  idPrefix: string;
}) {
  if (defs.length === 0) return <p className="text-xs text-muted-foreground">No attributes are defined for this workspace yet.</p>;
  return (
    <div className="space-y-2.5">
      {defs.map((d) => {
        const id = `${idPrefix}-${d.key}`;
        const v = values[d.key];
        const error = errors[d.key] ?? undefined;
        return (
          <Field key={d.key} label={d.label} htmlFor={id} error={error}>
            {d.type === "text" && <Input id={id} value={typeof v === "string" ? v : ""} disabled={disabled} aria-invalid={!!error} onChange={(e) => onChange(d.key, e.target.value)} />}
            {d.type === "number" && (
              <Input
                id={id}
                type="number"
                className="w-40"
                value={typeof v === "number" && Number.isFinite(v) ? String(v) : ""}
                disabled={disabled}
                aria-invalid={!!error}
                onChange={(e) => onChange(d.key, e.target.value === "" ? undefined : Number(e.target.value))}
              />
            )}
            {d.type === "date" && <Input id={id} type="date" className="w-44" value={typeof v === "string" ? v : ""} disabled={disabled} aria-invalid={!!error} onChange={(e) => onChange(d.key, e.target.value || undefined)} />}
            {d.type === "boolean" && (
              <Select value={v === true ? "yes" : v === false ? "no" : UNSET} disabled={disabled} onValueChange={(x) => onChange(d.key, x === "yes" ? true : x === "no" ? false : undefined)}>
                <SelectTrigger id={id} className="w-40" aria-label={d.label}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={UNSET}>Not set</SelectItem>
                  <SelectItem value="yes">Yes</SelectItem>
                  <SelectItem value="no">No</SelectItem>
                </SelectContent>
              </Select>
            )}
            {d.source && (d.type === "select" || d.type === "multi_select") && (
              <RowPicker id={id} label={d.label} source={d.source} multi={d.type === "multi_select"} value={v} disabled={disabled} invalid={!!error} onChange={(x) => onChange(d.key, x)} />
            )}
            {d.type === "select" && !d.source && (
              <Select value={typeof v === "string" ? v : UNSET} disabled={disabled} onValueChange={(x) => onChange(d.key, x === UNSET ? undefined : x)}>
                <SelectTrigger id={id} className="w-56" aria-label={d.label}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={UNSET}>Not set</SelectItem>
                  {(d.options ?? []).map((o) => (
                    <SelectItem key={o.value} value={o.value}>
                      {o.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
            {d.type === "multi_select" && !d.source && (
              <div id={id} role="group" aria-label={d.label} className="flex flex-wrap gap-x-4 gap-y-1.5">
                {(d.options ?? []).map((o) => {
                  const chosen = Array.isArray(v) ? (v as unknown[]) : [];
                  return (
                    <label key={o.value} className="flex items-center gap-1.5 text-xs">
                      <Checkbox
                        checked={chosen.includes(o.value)}
                        disabled={disabled}
                        onCheckedChange={(on) => onChange(d.key, on === true ? [...chosen, o.value] : chosen.filter((x) => x !== o.value))}
                      />
                      {o.label}
                    </label>
                  );
                })}
              </div>
            )}
          </Field>
        );
      })}
    </div>
  );
}
