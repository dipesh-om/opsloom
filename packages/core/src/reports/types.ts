// The reader's list of reports (`GET /v1/workspaces/:ws/my-reports`, spec §11.1). Defined here until @wb/types has it
// (the spec row is `{id, key, name, refreshedAt}[]`); the ops sidebar and the report page only need the first three.
// To swap: delete this type and import `MyReportDTO` from @wb/types; nothing else changes.
export interface MyReportDTO {
  id: string;
  key: string;
  name: string;
  refreshedAt?: string | null;
}
