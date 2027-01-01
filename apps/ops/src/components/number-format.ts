import { formatMoney, formatNumber } from "@wb/core/format";

/** Number formats for the ops app: Indian grouping (12,34,567) throughout, rupees for currency measures. Thin names over the shared `@wb/core/format`. */
export const formatCount = (n: number): string => formatNumber(n);

/** "₹12,34,567.50"; the input is returned as text when it is not a finite number. */
export const formatRupees = (value: unknown): string => formatMoney(value, "INR");
