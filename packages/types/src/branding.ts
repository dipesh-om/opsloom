import { z } from 'zod';

/** Workspace branding (CE-A2): lives in `workspaces.settings.branding`; the public login lookup returns `LoginBrandingDTO` only. */

/** Brand colours sit behind white text (buttons, tiles): WCAG AA for normal text is 4.5:1. */
export const BRAND_MIN_CONTRAST = 4.5;

const HEX6 = /^#[0-9a-f]{6}$/i;
const HOST = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+([a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;
const CONTROL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const printable = (v: string): boolean => !CONTROL.test(v);

/** A login host as stored: lower-cased, one trailing dot dropped (what a client sends as `location.hostname`). */
export const normalizeHost = (h: string): string => h.trim().toLowerCase().replace(/\.$/, '');

const channel = (v: number): number => {
  const c = v / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
};

/** WCAG relative luminance of `#rrggbb`. */
export function luminance(hex: string): number {
  const n = Number.parseInt(hex.slice(1), 16);
  return 0.2126 * channel((n >> 16) & 255) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255);
}

/** WCAG contrast ratio of a `#rrggbb` colour against white (1–21). */
export function contrastOnWhite(hex: string): number {
  return 1.05 / (luminance(hex) + 0.05);
}

/** WCAG contrast ratio of two `#rrggbb` colours (1–21). */
export function contrastBetween(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** The platform's default text and muted text on the page (`--foreground`, `--muted-foreground` of packages/ui globals.css, as sRGB). */
export const THEME_DEFAULT_TEXT = '#18181b';
export const THEME_MUTED_TEXT = '#686872';
/** The ops fonts a workspace may pick (self-hosted by the app; no runtime fetch). */
export const THEME_FONTS = ['geist', 'dm_sans', 'inter'] as const;
export type ThemeFont = (typeof THEME_FONTS)[number];

export const isBrandColor = (hex: string): boolean => HEX6.test(hex) && contrastOnWhite(hex) >= BRAND_MIN_CONTRAST;

/** https URL only (no credentials), or a same-site path (`/x`, never `//host`). */
export function isSafeLink(v: string, { httpsOnly = false }: { httpsOnly?: boolean } = {}): boolean {
  if (!httpsOnly && /^\/(?![/\\])[^\s]*$/.test(v)) return true;
  try {
    const u = new URL(v);
    return u.protocol === 'https:' && !u.username && !u.password;
  } catch {
    return false;
  }
}

export const PortalTileSchema = z.strictObject({
  key: z.string().regex(/^[a-z][a-z0-9_-]{0,23}$/),
  label: z.string().trim().min(1).max(40).refine(printable, 'No control characters'),
  url: z.string().max(500).refine((u) => printable(u) && isSafeLink(u), 'Use an https URL or a /path'),
  enabled: z.boolean().default(true),
});
export type PortalTile = z.infer<typeof PortalTileSchema>;

const hex6 = (what: string) => z.string().refine((c) => HEX6.test(c), `${what}: use #rrggbb`);

/** Decorative only (a band, a hero): no text sits on it, so there is no contrast rule. */
export const ThemeGradientSchema = z.strictObject({ from: hex6('from'), to: hex6('to') });

const BrandingBase = z.strictObject({
  displayName: z.string().trim().min(1).max(80).refine(printable, 'No control characters').optional(),
  logoUrl: z.string().max(500).refine((u) => printable(u) && isSafeLink(u, { httpsOnly: true }), 'Use an https URL').optional(),
  primaryColor: z
    .string()
    .refine((c) => HEX6.test(c), 'Use #rrggbb')
    .refine((c) => !HEX6.test(c) || contrastOnWhite(c) >= BRAND_MIN_CONTRAST, `Too light: white text on it needs a contrast of at least ${BRAND_MIN_CONTRAST}:1`)
    .optional(),
  /** Custom login host (a DNS name; stored lower-case), unique across workspaces and inert until verified. */
  host: z.string().max(254).transform(normalizeHost).pipe(z.string().regex(HOST, 'Use a DNS name such as login.example.com')).optional(),
  portalTiles: z.array(PortalTileSchema).max(8).refine((t) => new Set(t.map((x) => x.key)).size === t.length, 'Tile keys must be unique').optional(),
  /** UX-T1: the ops theme. Text colour on the page and on white cards (contrast guards below). */
  textColor: hex6('Text colour').optional(),
  /** UX-T1: the ops page background; cards stay white. */
  pageBackground: hex6('Page background').optional(),
  font: z.enum(THEME_FONTS).optional(),
  gradient: ThemeGradientSchema.optional(),
});

export const BrandingSchema = BrandingBase.superRefine((b, ctx) => {
  const bg = b.pageBackground ?? '#ffffff';
  const text = b.textColor ?? THEME_DEFAULT_TEXT;
  const need = (ok: boolean, path: string, message: string) => ok || ctx.addIssue({ code: 'custom', path: [path], message });
  if (b.textColor !== undefined && HEX6.test(b.textColor)) {
    need(contrastBetween(b.textColor, '#ffffff') >= BRAND_MIN_CONTRAST, 'textColor', `Too light on white cards: needs a contrast of at least ${BRAND_MIN_CONTRAST}:1`);
  }
  if (b.pageBackground !== undefined && HEX6.test(b.pageBackground) && (b.textColor === undefined || HEX6.test(b.textColor))) {
    need(contrastBetween(text, bg) >= BRAND_MIN_CONTRAST, b.textColor !== undefined ? 'textColor' : 'pageBackground', `Text on the page background needs a contrast of at least ${BRAND_MIN_CONTRAST}:1`);
    need(contrastBetween(THEME_MUTED_TEXT, bg) >= BRAND_MIN_CONTRAST, 'pageBackground', `Too dark: secondary text on it needs a contrast of at least ${BRAND_MIN_CONTRAST}:1`);
  }
});
export type Branding = z.infer<typeof BrandingSchema>;

/** The unauthenticated login lookup: nothing but what the login page paints. */
export const LoginBrandingDTOSchema = z.object({
  name: z.string(),
  slug: z.string(),
  logoUrl: z.string().nullable(),
  primaryColor: z.string().nullable(),
});
export type LoginBrandingDTO = z.infer<typeof LoginBrandingDTOSchema>;

/** `GET …/branding/host`: the DNS TXT record a manager publishes to verify the login host (CE-A2). */
export const HostChallengeDTOSchema = z.object({
  host: z.string(),
  verified: z.boolean(),
  recordName: z.string(),
  recordValue: z.string(),
});
export type HostChallengeDTO = z.infer<typeof HostChallengeDTOSchema>;
