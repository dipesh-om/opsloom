import { z } from 'zod';
import { CreateWorkflowRequestSchema } from './engine.ts';

/** SP-T4: workspace workflow templates. A template is a saved, masked export document; the list shape leaves the document out. */
export const WORKFLOW_TEMPLATE_NAME_MAX = 80;
export const WORKFLOW_TEMPLATE_DESCRIPTION_MAX = 500;
/** The most templates one workspace keeps (each may hold up to 1 MB). */
export const WORKFLOW_TEMPLATES_MAX = 100;

export const WorkflowTemplateCreateSchema = z.strictObject({
  versionId: z.string().uuid(),
  name: z.string().trim().min(1).max(WORKFLOW_TEMPLATE_NAME_MAX),
  description: z.string().trim().max(WORKFLOW_TEMPLATE_DESCRIPTION_MAX).optional(),
});
export type WorkflowTemplateCreate = z.infer<typeof WorkflowTemplateCreateSchema>;

export const WorkflowTemplateSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  sourceWorkflowKey: z.string(),
  states: z.number().int(),
  transitions: z.number().int(),
  createdBy: z.string().nullable(),
  createdAt: z.string(),
});
export type WorkflowTemplate = z.infer<typeof WorkflowTemplateSchema>;
export const WorkflowTemplateListSchema = z.array(WorkflowTemplateSchema);

/** `key` / `name` of the new workflow; both default to the template's own. */
export const WorkflowTemplateUseSchema = z.strictObject({
  key: CreateWorkflowRequestSchema.shape.key.optional(),
  name: CreateWorkflowRequestSchema.shape.name.optional(),
});
export type WorkflowTemplateUse = z.infer<typeof WorkflowTemplateUseSchema>;
