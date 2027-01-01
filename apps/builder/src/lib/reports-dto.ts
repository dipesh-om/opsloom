// The report DTOs are `@wb/types` (an-core Task 17). This file re-exports them for the designer and holds the few
// shapes the spec §11.1 names but `@wb/types` does not export yet (a save result with its problems; a preview).
import type { FilterItem, ReportColumnDTO } from "@wb/types";
export type {
  ReportAccessDTO,
  ReportBucket,
  ReportColumnDTO,
  ReportDefinition,
  ReportDimension,
  ReportDisplay,
  ReportDTO,
  ReportJoin,
  ReportMeasure,
  ReportRefreshDTO,
  ReportSource,
  ReportStatus,
  ReportSummaryDTO,
} from "@wb/types";
export type { FilterItem };
export type ColumnRef = string;

import type { ReportDTO } from "@wb/types";
export type ReportProblem = { path: string; code: string; message: string };
/** `PUT …/definition`: the saved report and what still blocks a build. */
export type ReportSaveResult = { report: ReportDTO; problems: ReportProblem[] };
/** `POST …/preview`: the first rows, live. */
export type ReportPreviewResult = { columns: ReportColumnDTO[]; rows: Record<string, unknown>[]; partial?: boolean };
