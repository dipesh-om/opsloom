import type { FileRef } from '@wb/types';

/** The files a stored file cell holds, or every photo of a photo checklist cell. */
export function heldFiles(cell: unknown): FileRef[] {
  if (Array.isArray(cell)) return cell as FileRef[];
  const shots = (cell as { shots?: Record<string, { photos?: FileRef[] }> } | null)?.shots;
  return shots && typeof shots === 'object' ? Object.values(shots).flatMap((s) => s?.photos ?? []) : [];
}
