"use client";

import { FilterIcon } from "lucide-react";
import type { RoleDTO, TableAction } from "@wb/types";
import { Badge } from "@wb/ui/components/badge";
import { Button } from "@wb/ui/components/button";
import { Checkbox } from "@wb/ui/components/checkbox";
import { ACTION_LABELS, TABLE_ACTIONS, cannotEmpty, type MatrixRow } from "@/components/access/matrix";

const NO_NONE = "No table-level 'none': this role gets the module default. Remove it in the module's Access dialog.";

/**
 * Roles x actions. A checkbox per cell; a granted action has a scope button (which rows it applies to). Rows for the
 * owner and admin roles read "All" and cannot be edited. With `inheritance` a row without its own grant shows the
 * module's default (badge "From module", "Override" copies it into an own grant), and an overridden row offers
 * "Reset to module default".
 */
export function ActionsMatrix({
  rows,
  roles,
  disabled,
  inheritance,
  onToggle,
  onScope,
  busy,
  onOverride,
  onReset,
}: {
  rows: MatrixRow[];
  roles: RoleDTO[];
  disabled: boolean;
  inheritance: boolean;
  onToggle: (row: MatrixRow, action: TableAction) => void;
  onScope: (row: MatrixRow, action: TableAction) => void;
  /** Role keys with an Override / Reset request running. */
  busy?: ReadonlySet<string>;
  onOverride?: (row: MatrixRow) => void;
  onReset?: (row: MatrixRow) => void;
}) {
  const name = (key: string) => roles.find((r) => r.key === key)?.name ?? key;
  return (
    <div className="overflow-x-auto rounded-lg border bg-background">
      <table className="w-full min-w-max text-sm" data-testid="actions-matrix">
        <thead>
          <tr className="border-b bg-muted/40 text-left text-xs text-muted-foreground">
            <th className="sticky left-0 z-10 w-56 min-w-56 max-w-56 bg-muted px-3 py-2 font-medium whitespace-nowrap">Role</th>
            {TABLE_ACTIONS.map((a) => (
              <th key={a} className="px-2 py-2 text-center font-medium whitespace-nowrap">
                {ACTION_LABELS[a]}
              </th>
            ))}
            {inheritance && <th className="min-w-64 px-3 py-2 font-medium whitespace-nowrap">Module default</th>}
          </tr>
        </thead>
        <tbody className="divide-y">
          {rows.map((row) => (
            <tr key={row.roleKey} data-testid={`access-row-${row.roleKey}`}>
              <th scope="row" className="sticky left-0 z-10 w-56 min-w-56 max-w-56 bg-background px-3 py-2 text-left font-medium">
                <span className="block truncate" title={name(row.roleKey)}>{name(row.roleKey)}</span>
                <span className="block truncate font-mono text-xs font-normal text-muted-foreground" title={row.roleKey}>{row.roleKey}</span>
              </th>
              {row.locked ? (
                <td colSpan={TABLE_ACTIONS.length} className="px-2 py-2 text-center text-muted-foreground">
                  All: this role always has full access
                </td>
              ) : (
                TABLE_ACTIONS.map((a) => {
                  const on = row.actions.includes(a);
                  const scoped = row.scopes[a] != null;
                  return (
                    <td key={a} className="px-2 py-2 text-center">
                      <div className="flex items-center justify-center gap-1">
                        <Checkbox
                          aria-label={`${row.roleKey} ${a}`}
                          checked={on}
                          disabled={disabled || (inheritance && cannotEmpty(row, a))}
                          title={inheritance && cannotEmpty(row, a) ? NO_NONE : undefined}
                          onCheckedChange={() => onToggle(row, a)}
                        />
                        {on && (
                          <Button
                            type="button"
                            variant={scoped ? "secondary" : "ghost"}
                            size="icon-xs"
                            aria-label={`Row scope ${row.roleKey} ${a}`}
                            title={scoped ? "Limited to some rows" : "All rows"}
                            disabled={disabled}
                            onClick={() => onScope(row, a)}
                          >
                            <FilterIcon />
                          </Button>
                        )}
                      </div>
                    </td>
                  );
                })
              )}
              {inheritance && (
                <td className="px-3 py-2">
                  {row.inheritedFrom === "module" ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant="secondary">From module</Badge>
                      {!disabled && (
                        <Button type="button" variant="link" size="xs" className="h-auto px-0" disabled={busy?.has(row.roleKey)}
                          onClick={() => onOverride?.(row)}>
                          Override
                        </Button>
                      )}
                    </div>
                  ) : row.overridesModule ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant="outline">Overridden</Badge>
                      {!disabled && (
                        <Button type="button" variant="link" size="xs" className="h-auto px-0" disabled={busy?.has(row.roleKey)}
                          onClick={() => onReset?.(row)}>
                          Reset to module default
                        </Button>
                      )}
                    </div>
                  ) : null}
                  {row.actions.length === 1 && cannotEmpty(row, row.actions[0]!) && (
                    <p data-testid="no-table-none" className="mt-1 max-w-xs text-xs text-muted-foreground">
                      {NO_NONE}
                    </p>
                  )}
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
