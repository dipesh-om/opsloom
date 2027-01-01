// The table settings' "Config data" switch: what the panel shows and sends, as plain functions (tested without a browser).
// The server decides again (alterTable): it also knows which columns a role sees masked or hidden, the builder cannot.
import { configColumnProblem, type AlterTableRequest, type ColumnDTO, type TableDTO } from "@wb/types";

export interface ConfigDataBlocker {
  code: "config_personal_column" | "config_file_column" | "config_table_has_rows";
  /** Column keys (never values). */
  columns: string[];
  message: string;
}

export interface ConfigDataView {
  on: boolean;
  /** The columns that can be the row key: live, plain (not system, calculated or a link). */
  keyCandidates: ColumnDTO[];
  /** The current row key column id, when the table is config data. */
  rowKeyId: string | null;
  /** Reasons the switch cannot be turned on (empty when it can). Turning it off is always possible. */
  blockers: ConfigDataBlocker[];
}

const live = (t: TableDTO): ColumnDTO[] => t.columns.filter((c) => c.deletedAt === null);
const labelOf = (t: TableDTO, keys: string[]): string => keys.map((k) => t.columns.find((c) => c.key === k)?.label ?? k).join(", ");

export function configDataView(table: TableDTO): ConfigDataView {
  const cols = live(table).filter((c) => !c.isSystem);
  const on = table.dataRole === "config";
  const blockers: ConfigDataBlocker[] = [];
  if (!on) {
    const personal = cols.filter((c) => configColumnProblem({ type: c.type, masked: c.mask != null }, true) === "config_personal_column").map((c) => c.key);
    if (personal.length > 0) {
      blockers.push({
        code: "config_personal_column",
        columns: personal,
        message: `Config data is shared between workspaces, so it can't hold personal or masked columns: ${labelOf(table, personal)}.`,
      });
    }
    const files = cols.filter((c) => configColumnProblem({ type: c.type, masked: false }, true) === "config_file_column").map((c) => c.key);
    if (files.length > 0) {
      blockers.push({ code: "config_file_column", columns: files, message: `Config data can't hold files or photos: ${labelOf(table, files)}.` });
    }
  }
  return {
    on,
    keyCandidates: cols.filter((c) => c.calc === null && c.type !== "link"),
    rowKeyId: table.rowKeyColumnId ?? null,
    blockers,
  };
}

/** The request for the chosen state: turning on needs a row key; turning off drops it. Null when nothing is chosen yet or nothing changes. */
export function configDataRequest(table: TableDTO, want: { on: boolean; rowKeyId: string | null }): AlterTableRequest | null {
  const have = table.dataRole === "config";
  if (!want.on) return have ? { dataRole: "operational", rowKeyColumn: null } : null;
  if (want.rowKeyId === null) return null;
  if (have && table.rowKeyColumnId === want.rowKeyId) return null;
  return have ? { rowKeyColumn: want.rowKeyId } : { dataRole: "config", rowKeyColumn: want.rowKeyId };
}

/** Whether the picked key is a change of the key of a table that is already config data: that needs the person's confirmation (it changes what identifies every row across workspaces). */
export function rowKeyChangePending(table: TableDTO, picked: string): boolean {
  return table.dataRole === "config" && picked !== "" && picked !== (table.rowKeyColumnId ?? "");
}

/** What the server's refusal means to the person (its reason code, never a value). */
export function configDataRefusal(reason: unknown): string | null {
  switch (reason) {
    case "config_personal_column":
      return "A personal, masked or access-restricted column is in this table, so it can't be config data.";
    case "config_file_column":
      return "A file or photo column is in this table, so it can't be config data.";
    case "config_table_has_rows":
      return "This table already has rows. Only an empty table can become config data.";
    case "config_no_row_key":
      return "Pick the column that identifies a row (its row key).";
    case "row_key_not_unique":
      return "The row key must be filled and different on every row.";
    case "config_row_key_not_enforced":
      return "The row key column must be required and unique first. Turn both on for that column, then try again.";
    case "config_row_key_enforced":
      return "This column is the row key of a config data table, so it stays required and unique.";
    case "config_links_operational":
      return "Config data can only link to other config data tables, and operational tables can't be linked from it.";
    default:
      return null;
  }
}
