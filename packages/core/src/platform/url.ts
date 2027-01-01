// NEXT_PUBLIC_* values are inlined at build time, so they must be read with literal property access.
export function platformUrl(): string {
  const url = process.env.NEXT_PUBLIC_PLATFORM_URL;
  if (!url) throw new Error("NEXT_PUBLIC_PLATFORM_URL must be set (see .env.example).");
  return url;
}
