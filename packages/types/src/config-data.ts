// (CE-L2 17) The rules a table must meet to hold config data (rows a package carries). One place, read by the config-format lint (a package's tables),
// the server when a table is marked config (alterTable and the config apply) and the builder (to say why the toggle is off). No values, keys only.

/** Column types that hold files or photos: never in a config-data table. */
export const CONFIG_FILE_COLUMN_TYPES: ReadonlySet<string> = new Set(['file', 'photo_checklist']);

/** Column types whose values are people or contact details: personal, never in a config-data table (the export leaves their values out for the same reason). */
export const CONFIG_PERSONAL_COLUMN_TYPES: ReadonlySet<string> = new Set(['member', 'created_by', 'updated_by', 'email', 'phone', 'location', 'sensitive']);

export type ConfigColumnProblem = 'config_personal_column' | 'config_file_column';

export interface ConfigColumnFacts {
  type: string;
  /** A mask is set on the column. */
  masked: boolean;
  /** Any role sees the column masked or hidden (column access). Only the server knows it. */
  restricted?: boolean;
}

/**
 * Why a column cannot be in a config-data table, or null. `strict` (the server's and the builder's reading) also counts a restricted column and a personal
 * type; the package lint reads the mask only (what the file itself says) and keeps its older reading.
 */
export function configColumnProblem(c: ConfigColumnFacts, strict: boolean): ConfigColumnProblem | null {
  if (c.masked) return 'config_personal_column';
  if (strict && (c.restricted === true || CONFIG_PERSONAL_COLUMN_TYPES.has(c.type))) return 'config_personal_column';
  if (CONFIG_FILE_COLUMN_TYPES.has(c.type)) return 'config_file_column';
  return null;
}

/** The most live rows a config-data table may hold (spec section 6): the server refuses the row that would be the next one. */
export const CONFIG_ROW_LIMIT = 5000;
