import { z } from 'zod';

// CE-O3: the photo checklist column. The column's `options.checklist` defines groups of shots; a cell holds the photos
// taken per shot (a remark per photo, N/A per shot) and an optional Ok / Not Ok verdict per group. Pure (no I/O): the
// descriptor, the server and the browser all run `validatePhotoChecklist`, so the server is the authority and the UI mirrors it.

export const PHOTO_CHECKLIST_LIMITS = Object.freeze({
  groups: 12,
  shots: 40,
  maxPhotosPerShot: 10,
  defaultMaxPhotos: 5,
  photosPerCell: 100,
  title: 80,
  remark: 280,
});

/** Photo types: phone-camera formats (HEIC/HEIF are accepted as stored, no conversion). No gif, pdf or anything else. */
const PHOTO_TYPES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'image/png': ['png'], 'image/jpeg': ['jpg', 'jpeg'], 'image/webp': ['webp'], 'image/heic': ['heic'], 'image/heif': ['heif'],
});
export const PHOTO_MIMES: readonly string[] = Object.freeze(Object.keys(PHOTO_TYPES));
const MAX_NAME = 255; // = FILE_LIMITS.maxName (not imported: rows.ts imports columns.ts, which imports this file)

/** The mime is a photo type AND the file extension matches it (the same rule as isMimeAllowed, narrowed to photos). */
export function isPhotoMime(mime: string, fileName: string): boolean {
  const m = mime.split(';')[0]!.trim().toLowerCase();
  const exts = PHOTO_TYPES[m];
  const dot = fileName.lastIndexOf('.');
  if (!exts || dot <= 0 || dot === fileName.length - 1) return false;
  return exts.includes(fileName.slice(dot + 1).toLowerCase());
}

const ID_RE = /^[a-z0-9_-]{1,40}$/;
const CONTROL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const label = z.string().trim().min(1).max(PHOTO_CHECKLIST_LIMITS.title).refine((v) => !CONTROL.test(v), 'No control characters');

export const ChecklistShotSchema = z.strictObject({
  id: z.string().regex(ID_RE),
  label,
  /** A required shot needs `min` photos, or N/A when `allowNa`. Default true. */
  required: z.boolean().optional(),
  min: z.number().int().min(1).max(PHOTO_CHECKLIST_LIMITS.maxPhotosPerShot).optional(),
  max: z.number().int().min(1).max(PHOTO_CHECKLIST_LIMITS.maxPhotosPerShot).optional(),
  /** The shot may be marked N/A instead of photographed. Default true. */
  allowNa: z.boolean().optional(),
});
export type ChecklistShot = z.infer<typeof ChecklistShotSchema>;

export const ChecklistGroupSchema = z.strictObject({
  id: z.string().regex(ID_RE),
  title: label,
  /** The group carries an Ok / Not Ok verdict (needed when the column is required). Default false. */
  verdict: z.boolean().optional(),
  shots: z.array(ChecklistShotSchema).min(1).max(PHOTO_CHECKLIST_LIMITS.shots),
});
export type ChecklistGroup = z.infer<typeof ChecklistGroupSchema>;

export const PhotoChecklistOptionsSchema = z
  .strictObject({ groups: z.array(ChecklistGroupSchema).min(1).max(PHOTO_CHECKLIST_LIMITS.groups) })
  .superRefine((o, ctx) => {
    const seenGroups = new Set<string>();
    const seenShots = new Set<string>();
    let shots = 0;
    for (const [gi, g] of o.groups.entries()) {
      if (seenGroups.has(g.id)) ctx.addIssue({ code: 'custom', path: ['groups', gi, 'id'], message: `Duplicate group id "${g.id}"` });
      seenGroups.add(g.id);
      for (const [si, s] of g.shots.entries()) {
        shots++;
        if (seenShots.has(s.id)) ctx.addIssue({ code: 'custom', path: ['groups', gi, 'shots', si, 'id'], message: `Duplicate shot id "${s.id}"` });
        seenShots.add(s.id);
        if ((s.min ?? 1) > (s.max ?? PHOTO_CHECKLIST_LIMITS.defaultMaxPhotos)) ctx.addIssue({ code: 'custom', path: ['groups', gi, 'shots', si, 'min'], message: 'min is more than max' });
      }
    }
    if (shots > PHOTO_CHECKLIST_LIMITS.shots) ctx.addIssue({ code: 'custom', path: ['groups'], message: `At most ${PHOTO_CHECKLIST_LIMITS.shots} shots in all` });
  });
export type PhotoChecklistOptions = z.infer<typeof PhotoChecklistOptionsSchema>;

export interface PhotoRef {
  path: string;
  name: string;
  size: number;
  mime: string;
  remark?: string;
}
export interface PhotoChecklistValue {
  shots: Record<string, { photos: PhotoRef[]; na?: true; remark?: string }>;
  groups?: Record<string, { verdict: 'ok' | 'not_ok' }>;
}

export const PhotoChecklistValueSchema: z.ZodType<PhotoChecklistValue> = z.object({
  shots: z.record(z.string(), z.object({ photos: z.array(z.object({ path: z.string(), name: z.string(), size: z.number(), mime: z.string(), remark: z.string().optional() })), na: z.literal(true).optional(), remark: z.string().optional() })),
  groups: z.record(z.string(), z.object({ verdict: z.enum(['ok', 'not_ok']) })).optional(),
});

const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export type ChecklistResult = { ok: true; value: PhotoChecklistValue | null } | { ok: false; message: string };

/** What is still missing for a complete checklist (empty when complete): one line per short shot / group without a verdict. */
export function checklistShortfalls(options: PhotoChecklistOptions, value: PhotoChecklistValue | null): string[] {
  const out: string[] = [];
  for (const g of options.groups) {
    for (const s of g.shots) {
      if (s.required === false) continue;
      const cell = value?.shots[s.id];
      if (cell?.na === true) continue;
      const have = cell?.photos.length ?? 0;
      const need = s.min ?? 1;
      if (have < need) out.push(`${s.label}: ${need - have} more photo${need - have === 1 ? '' : 's'} needed${s.allowNa === false ? '' : ' (or mark N/A)'}`);
    }
    if (g.verdict === true && value?.groups?.[g.id] === undefined) out.push(`${g.title}: choose Ok or Not Ok`);
  }
  return out;
}

/**
 * Checks and normalises a cell value against the column's checklist. Structure is always checked (unknown shot or group
 * ids, per-shot counts, N/A rules, photo types, remark lengths). Completeness (every required shot satisfied, a verdict
 * on every verdict group) is checked when `required`. An empty value is `null`, or `Required` when `required`.
 */
export function validatePhotoChecklist(options: PhotoChecklistOptions | undefined, value: unknown, required: boolean): ChecklistResult {
  if (!options) return { ok: false, message: 'This checklist column is not configured' };
  const empty = value === undefined || value === null || (isPlain(value) && Object.keys(value).length === 0);
  if (empty) return required ? { ok: false, message: 'Required' } : { ok: true, value: null };
  if (!isPlain(value)) return { ok: false, message: 'Expected a photo checklist' };
  for (const k of Object.keys(value)) if (k !== 'shots' && k !== 'groups') return { ok: false, message: `Unknown field "${k}"` };

  const shotDefs = new Map(options.groups.flatMap((g) => g.shots.map((s) => [s.id, s] as const)));
  const groupDefs = new Map(options.groups.map((g) => [g.id, g] as const));
  const out: PhotoChecklistValue = { shots: {} };
  let photos = 0;

  const shots = value.shots ?? {};
  if (!isPlain(shots)) return { ok: false, message: 'Expected shots' };
  for (const [id, raw] of Object.entries(shots)) {
    const def = shotDefs.get(id);
    if (!def) return { ok: false, message: `Unknown shot "${id}"` };
    if (!isPlain(raw)) return { ok: false, message: `${def.label}: expected an object` };
    for (const k of Object.keys(raw)) if (k !== 'photos' && k !== 'na' && k !== 'remark') return { ok: false, message: `${def.label}: unknown field "${k}"` };
    const list = raw.photos ?? [];
    if (!Array.isArray(list)) return { ok: false, message: `${def.label}: expected a list of photos` };
    const max = def.max ?? PHOTO_CHECKLIST_LIMITS.defaultMaxPhotos;
    if (list.length > max) return { ok: false, message: `${def.label}: at most ${max} photo${max === 1 ? '' : 's'}` };
    const kept: PhotoRef[] = [];
    for (const p of list) {
      if (!isPlain(p)) return { ok: false, message: `${def.label}: expected a photo` };
      for (const k of Object.keys(p)) if (!['path', 'name', 'size', 'mime', 'remark'].includes(k)) return { ok: false, message: `${def.label}: unknown photo field "${k}"` };
      const { path, name, size, mime, remark } = p;
      if (typeof path !== 'string' || path === '' || typeof name !== 'string' || name.length > MAX_NAME || typeof mime !== 'string') return { ok: false, message: `${def.label}: expected a photo` };
      if (typeof size !== 'number' || !Number.isFinite(size) || size < 0) return { ok: false, message: `${def.label}: expected a photo` };
      if (!isPhotoMime(mime, name)) return { ok: false, message: `${def.label}: ${name} is not a photo type that is allowed` };
      if (remark !== undefined && (typeof remark !== 'string' || remark.length > PHOTO_CHECKLIST_LIMITS.remark || CONTROL.test(remark))) return { ok: false, message: `${def.label}: a remark is at most ${PHOTO_CHECKLIST_LIMITS.remark} characters` };
      kept.push(remark ? { path, name, size, mime, remark } : { path, name, size, mime });
    }
    const na = raw.na;
    if (na !== undefined && na !== true) return { ok: false, message: `${def.label}: N/A must be true` };
    if (na === true && def.allowNa === false) return { ok: false, message: `${def.label}: cannot be marked N/A` };
    if (na === true && kept.length > 0) return { ok: false, message: `${def.label}: a shot marked N/A has no photos` };
    const shotRemark = raw.remark;
    if (shotRemark !== undefined && (typeof shotRemark !== 'string' || shotRemark.length > PHOTO_CHECKLIST_LIMITS.remark || CONTROL.test(shotRemark))) return { ok: false, message: `${def.label}: a remark is at most ${PHOTO_CHECKLIST_LIMITS.remark} characters` };
    photos += kept.length;
    if (kept.length === 0 && na !== true) continue; // an untouched shot is simply absent
    const entry: PhotoChecklistValue['shots'][string] = na === true ? { photos: [], na: true } : { photos: kept };
    if (shotRemark) entry.remark = shotRemark; // e.g. why the shot is N/A
    out.shots[id] = entry;
  }
  if (photos > PHOTO_CHECKLIST_LIMITS.photosPerCell) return { ok: false, message: `At most ${PHOTO_CHECKLIST_LIMITS.photosPerCell} photos in all` };

  const verdicts = value.groups ?? {};
  if (!isPlain(verdicts)) return { ok: false, message: 'Expected group verdicts' };
  for (const [id, raw] of Object.entries(verdicts)) {
    const def = groupDefs.get(id);
    if (!def) return { ok: false, message: `Unknown group "${id}"` };
    if (def.verdict !== true) return { ok: false, message: `${def.title}: this group has no verdict` };
    if (!isPlain(raw) || Object.keys(raw).some((k) => k !== 'verdict') || (raw.verdict !== 'ok' && raw.verdict !== 'not_ok')) return { ok: false, message: `${def.title}: choose Ok or Not Ok` };
    (out.groups ??= {})[id] = { verdict: raw.verdict };
  }

  if (Object.keys(out.shots).length === 0 && out.groups === undefined) return required ? { ok: false, message: 'Required' } : { ok: true, value: null };
  if (required) {
    const missing = checklistShortfalls(options, out);
    if (missing.length > 0) return { ok: false, message: missing[0]! + (missing.length > 1 ? ` (and ${missing.length - 1} more)` : '') };
  }
  return { ok: true, value: out };
}

/** "3 of 5 shots" for lists and exports: shots with a photo or N/A, over the shots defined. */
export function checklistSummary(options: PhotoChecklistOptions | undefined, value: PhotoChecklistValue | null): string {
  if (!options || !value) return '';
  const total = options.groups.reduce((n, g) => n + g.shots.length, 0);
  const defined = new Set(options.groups.flatMap((g) => g.shots.map((s) => s.id)));
  const done = Object.entries(value.shots).filter(([id, s]) => defined.has(id) && (s.na === true || s.photos.length > 0)).length; // shots removed from the checklist do not count
  return `${done} of ${total} shots`;
}
