"use client";

import type { AccessLevel, ColumnDTO, RoleDTO } from "@wb/types";
import type { MatrixRow } from "@/components/access/matrix";
import { nativeSelectClass } from "@wb/ui/lib/native-select";

export type ColumnCell = { level: AccessLevel; inherited: boolean; inheritLevel: AccessLevel };

const LEVELS: { value: AccessLevel | "inherit"; label: string }[] = [
  { value: "hidden", label: "Hidden" },
  { value: "read", label: "Read" },
  { value: "edit", label: "Edit" },
];

/**
 * Roles x columns: hidden, read, edit, or inherit (from the role's actions). Status columns are changed by workflows
 * only, so they read "engine only". Owner and admin see everything and are not listed.
 */
export function ColumnGrid({
  rows,
  roles,
  columns,
  disabled,
  cell,
  onChange,
}: {
  rows: MatrixRow[];
  roles: RoleDTO[];
  columns: ColumnDTO[];
  disabled: boolean;
  cell: (row: MatrixRow, columnId: string) => ColumnCell;
  onChange: (row: MatrixRow, columnId: string, level: AccessLevel | null) => void;
}) {
  const editable = rows.filter((r) => !r.locked);
  if (editable.length === 0 || columns.length === 0) return <p className="text-sm text-muted-foreground">No roles or columns to set levels for.</p>;
  return (
    <div className="overflow-x-auto rounded-lg border bg-background">
      <table className="w-full min-w-max text-sm" data-testid="column-grid">
        <thead>
          <tr className="border-b bg-muted/40 text-left text-xs text-muted-foreground">
            <th className="sticky left-0 z-10 w-56 min-w-56 max-w-56 bg-muted px-3 py-2 font-medium whitespace-nowrap">Column</th>
            {editable.map((r) => (
              <th key={r.roleKey} className="w-40 min-w-40 max-w-40 px-2 py-2 font-medium">
                <span className="block truncate" title={roles.find((x) => x.key === r.roleKey)?.name ?? r.roleKey}>
                  {roles.find((x) => x.key === r.roleKey)?.name ?? r.roleKey}
                </span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y">
          {columns.map((c) => (
            <tr key={c.id} data-testid={`column-row-${c.key}`}>
              <th scope="row" className="sticky left-0 z-10 w-56 min-w-56 max-w-56 bg-background px-3 py-2 text-left font-medium">
                <span className="block truncate" title={c.label}>{c.label}</span>
                <span className="block truncate font-mono text-xs font-normal text-muted-foreground" title={c.key}>{c.key}</span>
              </th>
              {editable.map((r) => {
                if (c.type === "status" || c.statusWorkflowId) {
                  return (
                    <td key={r.roleKey} className="px-2 py-2 text-xs text-muted-foreground">
                      engine only
                    </td>
                  );
                }
                const v = cell(r, c.id);
                return (
                  <td key={r.roleKey} className="px-2 py-2">
                    <select
                      aria-label={`${r.roleKey} ${c.key} level`}
                      className={`${nativeSelectClass} disabled:opacity-50`}
                      disabled={disabled}
                      value={v.inherited ? "inherit" : v.level}
                      onChange={(e) => onChange(r, c.id, e.target.value === "inherit" ? null : (e.target.value as AccessLevel))}
                    >
                      {LEVELS.map((l) => (
                        <option key={l.value} value={l.value}>
                          {l.label}
                        </option>
                      ))}
                      <option value="inherit">{`Inherit (${v.inheritLevel})`}</option>
                    </select>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
