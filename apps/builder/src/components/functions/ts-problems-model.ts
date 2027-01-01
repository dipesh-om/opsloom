// The shape of one TypeScript problem in the function editor (shared by the Monaco seam and the problems list).
export interface TsProblem {
  message: string;
  code: number;
  severity: "error" | "warning" | "info";
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
}
