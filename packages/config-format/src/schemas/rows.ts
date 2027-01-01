import { z } from 'zod';

/**
 * `tables/<table>/rows.yaml` (or `rows.csv`): the rows of a config-data table, keyed by the table's `rowKey` column. A row maps column keys
 * to cell values; system and calculated columns are not written.
 */
export const RowsFileSchema = z.strictObject({ rows: z.array(z.record(z.string(), z.unknown())) });
export type RowsFile = z.infer<typeof RowsFileSchema>;
