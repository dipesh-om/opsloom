// Editor typings for the helper library `h` (plan Track L Task 2). Keep in step with `Helpers` in create-helpers.ts.
export const HELPERS_DTS = `/** A \`YYYY-MM-DD\` date or an ISO instant with an offset (\`2026-09-27T10:30:00Z\`). All arithmetic is UTC. */
declare type DateString = string;

declare interface Helpers {
  date: {
    /** The call's clock (an ISO instant). \`Date.now()\`, \`new Date()\` and \`Math.random()\` are unavailable. */
    now(): string;
    /** Today's date in UTC, \`YYYY-MM-DD\`. */
    today(): string;
    /** Normalises a date (\`YYYY-MM-DD\`) or an ISO instant (to \`…Z\`); anything else gives null. */
    parse(s: unknown): string | null;
    /** Adds whole days; returns the same kind (date or instant) as \`d\`. */
    addDays(d: DateString, n: number): string;
    /** Adds whole months, clamping to the month end (\`2026-01-31\` + 1 → \`2026-02-28\`). */
    addMonths(d: DateString, n: number): string;
    /** Calendar days from \`b\` to \`a\` (UTC dates): \`diffDays("2026-10-01", "2026-09-27") === 4\`. */
    diffDays(a: DateString, b: DateString): number;
    /** First day of the month, \`YYYY-MM-DD\`. */
    startOfMonth(d: DateString): string;
    /** Last day of the month, \`YYYY-MM-DD\`. */
    endOfMonth(d: DateString): string;
    /** True when \`a\` is strictly earlier than \`b\` (a date is midnight UTC). */
    isBefore(a: DateString, b: DateString): boolean;
    /** Formats the UTC date: \`'YYYY-MM-DD'\`, \`'DD/MM/YYYY'\` or \`'MMM D, YYYY'\` (\`Sep 7, 2026\`). */
    format(d: DateString, pattern: 'YYYY-MM-DD' | 'DD/MM/YYYY' | 'MMM D, YYYY'): string;
  };
  math: {
    /** Rounds half away from zero on the decimal value (\`round(1.005, 2) === 1.01\`); places clamped to -10..10. */
    round(n: number, places?: number): number;
    /** Sum of the numbers (0 for an empty list). */
    sum(xs: number[]): number;
    /** Mean of the numbers; null for an empty list. */
    avg(xs: number[]): number | null;
    /** Smallest number; null for an empty list. */
    min(xs: number[]): number | null;
    /** Largest number; null for an empty list. */
    max(xs: number[]): number | null;
    /** \`n\` limited to \`lo..hi\`. */
    clamp(n: number, lo: number, hi: number): number;
  };
  string: {
    trim(s: string): string;
    /** Full Unicode lower case. */
    lower(s: string): string;
    /** Full Unicode upper case (\`upper("straße") === "STRASSE"\`). */
    upper(s: string): string;
    /** Pads to \`len\` with \`ch\` (default ' ') at the start (default) or the end. */
    pad(s: string, len: number, ch?: string, side?: 'start' | 'end'): string;
    /** URL slug: NFKD, accents dropped, lower case, runs of other characters → '-' (\`"Crème Brûlée!"\` → \`"creme-brulee"\`). */
    slug(s: string): string;
    /** Substring test; \`{ci: true}\` ignores case. */
    contains(s: string, sub: string, opts?: { ci?: boolean }): boolean;
    /** Replaces \`{{path}}\` with values from \`data\` in one pass; a missing or null value gives ''. */
    template(tpl: string, data: unknown): string;
  };
  number: {
    /** Formats without Intl: \`decimals\` 0..10 (default: as needed, up to 10), \`grouping\` 'intl' (1,234,567, default), 'indian' (12,34,567) or 'none', and a \`prefix\` such as '₹' (after the minus sign). */
    format(n: number, opts?: { decimals?: number; grouping?: 'intl' | 'indian' | 'none'; prefix?: string }): string;
    /** Parses ASCII digits with optional ',' separators and one '.'; anything else gives null. */
    parse(s: unknown): number | null;
  };
  json: {
    /** Reads a dotted path (\`"a.b.0"\`) or a key list through own properties only; \`fallback\` when missing. */
    get(obj: unknown, path: string | Array<string | number>, fallback?: unknown): any;
    /** A copy with only \`keys\`. */
    pick(obj: object, keys: string[]): Record<string, any>;
    /** A copy without \`keys\`. */
    omit(obj: object, keys: string[]): Record<string, any>;
    /** Deep copy of JSON-like data. */
    clone(v: any): any;
    /** Deep merge of plain objects (b wins; arrays are replaced); skips __proto__, constructor and prototype keys. */
    merge(a: object, b: object): Record<string, any>;
  };
}

/** The helper library, also passed to your function as its second argument. */
declare const h: Helpers;
`;
