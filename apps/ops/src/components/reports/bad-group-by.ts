import { PlatformHttpError } from "@wb/types";

/** The server refused the grouping asked for (too many keys, a repeat, an empty key or a measure; an unknown key is `unknown_column`): `invalid_filter` with reason `bad_group_by`. */
export const isBadGroupBy = (e: unknown): boolean => e instanceof PlatformHttpError && (e.details as { reason?: string } | undefined)?.reason === "bad_group_by";
