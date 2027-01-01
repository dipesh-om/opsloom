import { z } from 'zod';

// The `panel` form field shows a read-only piece of data next to the fields; the `photo_checklist` field can show an
// earlier checklist for comparison. Both live in a field's `rules`. A panel has no value: it is never submitted.

/** Where a panel reads from. Every source uses an existing read; none adds a new one. */
export const PanelSourceSchema = z.discriminatedUnion('kind', [
  /** The record behind a link column of the bound row. */
  z.strictObject({ kind: z.literal('link'), column: z.string().min(1) }),
  /** A related view of the bound row. The view must be placed on `step_form`. */
  z.strictObject({ kind: z.literal('view'), view: z.string().min(1) }),
  /** The result of a form action; `show` maps a label to a result path. */
  z.strictObject({ kind: z.literal('action'), action: z.string().min(1), show: z.record(z.string(), z.string()) }),
]);
export type PanelSource = z.infer<typeof PanelSourceSchema>;

export const PanelRulesSchema = z.strictObject({
  source: PanelSourceSchema,
  columns: z.array(z.string().min(1)).optional(),
  refresh: z.boolean().optional(),
});
export type PanelRules = z.infer<typeof PanelRulesSchema>;

/** A `photo_checklist` field shows an earlier step's checklist: the status column and the steps to read it from. */
export const PhotoCompareSchema = z.strictObject({
  from: z.literal('step'),
  statusColumn: z.string().min(1),
  steps: z.array(z.string().min(1)).min(1),
});
export type PhotoCompare = z.infer<typeof PhotoCompareSchema>;
