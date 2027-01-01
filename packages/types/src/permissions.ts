import { z } from 'zod';

export const PERMISSION_KEYS = [
  'manage_workspace', 'invite_members', 'manage_members', 'manage_roles', 'manage_access', 'manage_modules',
  'manage_tables', 'design_workflows', 'publish_workflows', 'manage_forms', 'manage_functions', 'manage_integrations',
  'manage_inflow', 'view_inflow_runs', 'monitor_runs', 'view_audit', 'export_data',
  'manage_rules', 'publish_rules', 'manage_reports',
  'ledger_read', 'ledger_read_owned', 'ledger_post', 'ledger_request_manual', 'ledger_approve_manual', 'ledger_manage_buckets', 'ledger_manage_settings',
  'unmask_data', 'migration_overdue_manage', 'run_inflow_import',
] as const;
export type PermissionKey = (typeof PERMISSION_KEYS)[number];
export const PermissionKeyEnum = z.enum(PERMISSION_KEYS);

export const SYSTEM_ROLE_KEYS = ['owner', 'admin', 'member'] as const;
export const ROLE_KEY_RE = /^[a-z][a-z0-9_]{1,40}$/;

export const PermissionInfoDTOSchema = z.object({
  key: PermissionKeyEnum,
  label: z.string(),
  description: z.string(),
  group: z.string(),
});
export type PermissionInfoDTO = z.infer<typeof PermissionInfoDTOSchema>;
