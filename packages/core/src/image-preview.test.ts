import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { isPreviewableImage } from "./image-preview.ts";

describe("[ops-ui] image preview allowlist (CE-O2)", () => {
  test("raster formats preview; SVG and every other type are plain file chips", () => {
    for (const m of ["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "IMAGE/PNG", "image/png; charset=binary"]) assert.equal(isPreviewableImage(m), true, m);
    for (const m of ["image/svg+xml", "image/svg+xml; charset=utf-8", "image/tiff", "image/x-icon", "image/", "application/pdf", "text/html", "", null, undefined]) assert.equal(isPreviewableImage(m), false, String(m));
  });
});
