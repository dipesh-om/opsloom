/** Client-side photo downscale before upload. HEIC/HEIF are accepted as-is (no browser decoder). */

export const MAX_EDGE = 1600;
const RESIZABLE = new Set(["image/jpeg", "image/png", "image/webp"]);

export const canResize = (mime: string): boolean => RESIZABLE.has(mime.toLowerCase());

/** Target size, or null when the image already fits (or the size is unusable). */
export function planResize(w: number, h: number, maxEdge: number): { width: number; height: number } | null {
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null;
  const longest = Math.max(w, h);
  if (longest <= maxEdge) return null;
  const k = maxEdge / longest;
  return { width: Math.max(1, Math.round(w * k)), height: Math.max(1, Math.round(h * k)) };
}

/** Returns a downscaled copy, or the original file when nothing applies or anything fails. */
export async function resizePhoto(file: File, maxEdge = MAX_EDGE): Promise<File> {
  if (!canResize(file.type) || typeof createImageBitmap !== "function") return file;
  try {
    const bmp = await createImageBitmap(file);
    const plan = planResize(bmp.width, bmp.height, maxEdge);
    if (!plan) {
      bmp.close();
      return file;
    }
    const canvas = document.createElement("canvas");
    canvas.width = plan.width;
    canvas.height = plan.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      bmp.close();
      return file;
    }
    ctx.drawImage(bmp, 0, 0, plan.width, plan.height);
    bmp.close();
    const type = file.type === "image/png" ? "image/png" : "image/jpeg";
    const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, type, 0.8));
    if (!blob || blob.size >= file.size) return file;
    const name = type === "image/jpeg" ? file.name.replace(/\.[^.]+$/, "") + ".jpg" : file.name;
    return new File([blob], name, { type, lastModified: file.lastModified });
  } catch {
    return file;
  }
}
