import type { PhotoChecklistValue, PhotoRef } from "@wb/types";

type Shot = PhotoChecklistValue["shots"][string];
function omit<T extends object, K extends keyof T>(o: T, key: K): Omit<T, K> {
  const copy = { ...o };
  delete copy[key];
  return copy;
}

const EMPTY: PhotoChecklistValue = { shots: {} };

/** Copy of the value with one shot replaced; an empty shot (no photos, not N/A, no remark) is removed. */
function withShot(v: PhotoChecklistValue | null, id: string, f: (s: Shot) => Shot): PhotoChecklistValue {
  const base = v ?? EMPTY;
  const next = f(base.shots[id] ?? { photos: [] });
  const shots = { ...base.shots };
  if (next.photos.length === 0 && next.na !== true && !next.remark) delete shots[id];
  else shots[id] = next;
  return { ...base, shots };
}

export const addPhoto = (v: PhotoChecklistValue | null, shot: string, photo: PhotoRef): PhotoChecklistValue =>
  withShot(v, shot, (s) => ({ ...omit(s, "na"), photos: [...s.photos, photo] }));

/** addPhoto within the shot's cap: null = the shot is full (the caller drops the photo); a path already there leaves the value as it is. */
export function addPhotoCapped(v: PhotoChecklistValue | null, shot: string, photo: PhotoRef, max: number): PhotoChecklistValue | null {
  const photos = v?.shots[shot]?.photos ?? [];
  if (v && photos.some((p) => p.path === photo.path)) return v;
  return photos.length >= max ? null : addPhoto(v, shot, photo);
}

export const removePhoto = (v: PhotoChecklistValue | null, shot: string, path: string): PhotoChecklistValue =>
  withShot(v, shot, (s) => ({ ...s, photos: s.photos.filter((p) => p.path !== path) }));

/** N/A and photos exclude each other: marking N/A drops the photos (the caller confirms first). */
export const setNa = (v: PhotoChecklistValue | null, shot: string, na: boolean): PhotoChecklistValue =>
  withShot(v, shot, (s) => {
    const rest = omit(s, "na");
    return na ? { ...rest, photos: [], na: true } : rest;
  });

export const setPhotoRemark = (v: PhotoChecklistValue | null, shot: string, path: string, remark: string): PhotoChecklistValue =>
  withShot(v, shot, (s) => ({
    ...s,
    photos: s.photos.map((p) => {
      if (p.path !== path) return p;
      const rest = omit(p, "remark");
      return remark ? { ...rest, remark } : rest;
    }),
  }));

export const setShotRemark = (v: PhotoChecklistValue | null, shot: string, remark: string): PhotoChecklistValue =>
  withShot(v, shot, (s) => {
    const rest = omit(s, "remark");
    return remark ? { ...rest, remark } : rest;
  });

export function setVerdict(v: PhotoChecklistValue | null, group: string, verdict: "ok" | "not_ok" | null): PhotoChecklistValue {
  const base = v ?? EMPTY;
  const groups = { ...(base.groups ?? {}) };
  if (verdict) groups[group] = { verdict };
  else delete groups[group];
  const rest = omit(base, "groups");
  return Object.keys(groups).length > 0 ? { ...rest, groups } : rest;
}

export const totalPhotos = (v: PhotoChecklistValue | null): number =>
  v ? Object.values(v.shots).reduce((n, s) => n + s.photos.length, 0) : 0;
