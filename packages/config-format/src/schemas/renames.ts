import { z } from 'zod';

export const RENAME_KINDS = ['table', 'column', 'workflow', 'state', 'transition', 'form', 'function', 'rule', 'report', 'connector', 'operation', 'role'] as const;

/** One journal entry, for example `column vehicles.puc -> vehicles.puc_expiry`. The journal is ordered and never sorted. */
export const RenameEntrySchema = z.strictObject({ kind: z.enum(RENAME_KINDS), from: z.string().min(1), to: z.string().min(1) });
export type RenameEntry = z.infer<typeof RenameEntrySchema>;

/** `workspace/renames.yaml` */
export const RenamesFileSchema = z.strictObject({ renames: z.array(RenameEntrySchema) });
export type RenamesFile = z.infer<typeof RenamesFileSchema>;
