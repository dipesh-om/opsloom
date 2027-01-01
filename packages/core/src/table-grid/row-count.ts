const count = new Intl.NumberFormat("en-US");

/** "1 row", "1,204 rows", "about 10,000 rows" for an estimate; null while the total is not known. */
export function rowCountLabel(total: number | null | undefined, isEstimate = false): string | null {
  if (total === null || total === undefined || !Number.isFinite(total) || total < 0) return null;
  const text = `${count.format(total)} ${total === 1 ? "row" : "rows"}`;
  return isEstimate ? `about ${text}` : text;
}
