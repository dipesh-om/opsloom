/**
 * Which files get an image preview (CE-O2). An allowlist of raster formats a browser decodes inside `<img>`: SVG is
 * deliberately not on it (an SVG can carry script, so it stays a plain file chip), and neither is any other `image/*`.
 */
const PREVIEWABLE = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"]);

export function isPreviewableImage(mime: string | null | undefined): boolean {
  return PREVIEWABLE.has((mime ?? "").split(";")[0]!.trim().toLowerCase());
}
