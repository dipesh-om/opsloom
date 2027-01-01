import { FILE_LIMITS, isMimeAllowed, isPhotoMime } from '@wb/types';

/**
 * CE-M5b: why the stored object may not be copied into a cell of `targetType`, or `null` when it may. Size and type are what storage
 * reports (never the caller's) and the answers are `upload-url`'s: `file_too_large` (413) past the cap, `mime_not_allowed` (415) for a
 * type or name the rule refuses; a photo checklist takes photos only.
 */
export function attachProblem(info: { size: number; mime: string }, name: string, targetType: 'file' | 'photo_checklist'): 'file_too_large' | 'mime_not_allowed' | null {
  if (info.size > FILE_LIMITS.maxBytes) return 'file_too_large';
  if (name.length > FILE_LIMITS.maxName || !isMimeAllowed(info.mime, name)) return 'mime_not_allowed';
  if (targetType === 'photo_checklist' && !isPhotoMime(info.mime, name)) return 'mime_not_allowed';
  return null;
}
