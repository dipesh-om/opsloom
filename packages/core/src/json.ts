// Dot-path lookup into JSON (same semantics as private.resolve and @wb/forms' resolvePath: '' or '$' is the
// root, a leading '$.' is stripped, array segments are indices, missing segments → undefined).
// Duplicated here (12 lines) so @wb/core has no runtime dependency on @wb/forms.
export function getPath(root: unknown, path: string): unknown {
  const trimmed = (path ?? "").trim();
  if (trimmed === "" || trimmed === "$") return root;
  let cur: unknown = root;
  for (const seg of trimmed.replace(/^\$\./, "").split(".")) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    if (Array.isArray(cur)) {
      const idx = Number(seg);
      if (!Number.isInteger(idx)) return undefined;
      cur = cur[idx];
    } else {
      cur = (cur as Record<string, unknown>)[seg];
    }
  }
  return cur;
}
