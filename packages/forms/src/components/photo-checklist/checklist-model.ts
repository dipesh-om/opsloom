// What the checklist input decides from data alone (no React): whether it may be submitted, what is still to do, and
// what the earlier checklist shows. Kept apart from the component so it runs under the plain unit-test runner.
import { checklistShortfalls, validatePhotoChecklist, type PhotoChecklistOptions, type PhotoChecklistValue, type PhotoRef } from "@wb/types";

export type UploadGate = {
  /** At least one photo is still queued or uploading. */
  uploading: boolean;
  /** One line per short shot or group without a verdict (empty when complete). */
  shortfalls: string[];
  /** The checklist is malformed (or, when `required`, incomplete); undefined when it passes. */
  invalid?: string;
};

/** `required` = the checklist must be complete (a required form field); the record page saves a partial one. */
export function uploadGate(options: PhotoChecklistOptions, value: PhotoChecklistValue | null, pending: number, required = false): UploadGate {
  const check = validatePhotoChecklist(options, value, required);
  return { uploading: pending > 0, shortfalls: checklistShortfalls(options, value), invalid: check.ok ? undefined : check.message };
}

export type CompareGroup = {
  id: string;
  title: string;
  verdict?: "ok" | "not_ok";
  shots: { id: string; label: string; na: boolean; remark?: string; photos: PhotoRef[] }[];
};

/** The earlier checklist laid out by group and shot, only what it has; null when there is nothing to show. */
export function compareView(options: PhotoChecklistOptions, compare: PhotoChecklistValue | null | undefined): CompareGroup[] | null {
  if (!compare) return null;
  const groups: CompareGroup[] = [];
  for (const g of options.groups) {
    const shots = g.shots
      .map((s) => {
        const cell = compare.shots?.[s.id];
        return { id: s.id, label: s.label, na: cell?.na === true, remark: cell?.remark, photos: cell?.photos ?? [] };
      })
      .filter((s) => s.photos.length > 0 || s.na);
    const verdict = compare.groups?.[g.id]?.verdict;
    if (shots.length > 0 || verdict) groups.push({ id: g.id, title: g.title, verdict: verdict ?? undefined, shots });
  }
  return groups.length > 0 ? groups : null;
}

export type CompareArgs = { statusColumn: string; steps: string[]; column: string };
export type ReadCompare = (statusColumn: string, steps: string[], column: string) => Promise<PhotoChecklistValue | null>;

/**
 * The earlier value through the host's read. Anything but a value (no host read, nothing earlier, a hidden row or
 * column, a failed read) is null: the field then shows nothing, never an error and never the hidden photos.
 */
export async function loadCompare(read: ReadCompare | undefined, args: CompareArgs): Promise<PhotoChecklistValue | null> {
  if (!read) return null;
  try {
    return (await read(args.statusColumn, args.steps, args.column)) ?? null;
  } catch {
    return null;
  }
}

/** The status line under the groups. */
export function uploadStatusText({ pending, failed, online }: { pending: number; failed: number; online: boolean }): string {
  const s = (n: number) => (n === 1 ? "" : "s");
  if (pending > 0) return online ? `Uploading ${pending} photo${s(pending)}…` : `${pending} photo${s(pending)} waiting for a connection`;
  if (failed > 0) return `${failed} upload${s(failed)} failed`;
  return "";
}
