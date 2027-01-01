/** `?v=N` of the form builder route: a positive integer, given once; anything else means "the default version". */
export function parseVersion(v: string | string[] | undefined): number | undefined {
  const s = Array.isArray(v) ? (v.length === 1 ? v[0] : undefined) : v;
  return s !== undefined && /^[1-9]\d{0,8}$/.test(s) ? Number(s) : undefined;
}

/** Which version to show: `?v=N` when the draft or published version has that number, else the draft, else the published one. */
export function chooseVersion<T extends { version: number }>(requested: number | undefined, draft: T | undefined, published: T | undefined): T | undefined {
  const asked = [draft, published].find((v) => v && v.version === requested);
  return asked ?? draft ?? published;
}
