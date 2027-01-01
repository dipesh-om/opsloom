import { PlatformHttpError } from "@wb/types";

/**
 * The row version the next press is made against. After `row_changed` it is the record's current version (so the next
 * press is judged on the new data); after any other refusal, or when the refresh fails, it stays what it was.
 */
export async function versionAfterRefusal(error: unknown, current: number | undefined, fetchVersion: () => Promise<number | undefined>): Promise<number | undefined> {
  if (!(error instanceof PlatformHttpError) || error.code !== "row_changed") return current;
  try {
    return (await fetchVersion()) ?? current;
  } catch {
    return current;
  }
}
