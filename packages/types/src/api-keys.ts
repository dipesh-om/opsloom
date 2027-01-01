import { z } from 'zod';

// FF4: per-client API keys. A key belongs to one workspace, carries a fixed set of scopes and an expiry; it is shown once.

/** The scope vocabulary. A route declares the scope it needs with `@ApiKeyScope(...)`; a key may hold only these. */
export const API_KEY_SCOPES = [
  'leads:write',
  'rows:read',
  'rows:write',
  'payments:ops',
  'migration:write',
  // Workspace config as code (`wb` CLI): read the package, plan a change, apply a plan. They may combine with each other and with
  // the ordinary scopes; only `migration:write` stays exclusive.
  'config:read',
  'config:plan',
  'config:apply',
  // SP-REQ-5: may name the person a call acts for (`X-On-Behalf-Of`, or the aliases `X-Frappe-User` and `X-Actor`). Attribution only, but a key
  // without it that sends one is refused (403), so a leaked key cannot put a person's name in the audit log.
  'actor:on_behalf_of',
] as const;
export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];
export const ApiKeyScopeEnum = z.enum(API_KEY_SCOPES);

export const API_KEY_MAX_EXPIRY_DAYS = 365;
export const API_KEY_DEFAULT_EXPIRY_DAYS = 90;

/**
 * Request signing (HMAC) of a key: `off` (no signing secret), `optional` (a signature header is verified when present, never
 * ignored) or `required` (every request must be signed). Fixed at creation; rotating the secret of an `off` key makes it `optional`.
 */
export const API_KEY_SIGNING_MODES = ['off', 'optional', 'required'] as const;
export const ApiKeySigningModeEnum = z.enum(API_KEY_SIGNING_MODES);
export type ApiKeySigningMode = z.infer<typeof ApiKeySigningModeEnum>;

export const CreateApiKeyRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    scopes: z.array(ApiKeyScopeEnum).min(1).max(API_KEY_SCOPES.length),
    expiresInDays: z.number().int().min(1).max(API_KEY_MAX_EXPIRY_DAYS).default(API_KEY_DEFAULT_EXPIRY_DAYS),
    signing: ApiKeySigningModeEnum.default('off'),
  })
  .strict()
  .refine((v) => new Set(v.scopes).size === v.scopes.length, { message: 'scopes must be unique', path: ['scopes'] })
  .refine((v) => !v.scopes.includes('migration:write') || v.scopes.length === 1, { message: 'migration:write cannot be combined with other scopes', path: ['scopes'] })
  ;
export type CreateApiKeyRequest = z.input<typeof CreateApiKeyRequestSchema>;

export const RevokeApiKeyRequestSchema = z.object({ reason: z.string().trim().min(1).max(500) }).strict();
export type RevokeApiKeyRequest = z.infer<typeof RevokeApiKeyRequestSchema>;

export const ApiKeyStatusEnum = z.enum(['active', 'expired', 'revoked']);

/** A key as listed: never the secret and never the hash; `prefix` is the public, non-secret identifier. */
export const ApiKeyDTOSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  prefix: z.string(),
  scopes: z.array(ApiKeyScopeEnum),
  status: ApiKeyStatusEnum,
  createdAt: z.string(),
  createdBy: z.string().uuid().nullable(),
  expiresAt: z.string(),
  lastUsedAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
  revokedReason: z.string().nullable(),
  revokedBy: z.string().uuid().nullable(),
  /** Request signing mode and when the signing secret was last set; never the secret itself. */
  signing: ApiKeySigningModeEnum,
  signingRotatedAt: z.string().nullable(),
});
export type ApiKeyDTO = z.infer<typeof ApiKeyDTOSchema>;

/** The create answer: the DTO plus the full key (returned this once, only its hash is stored) and, when signing is on, the signing secret (this once; stored only encrypted). */
export const CreatedApiKeyDTOSchema = ApiKeyDTOSchema.extend({ key: z.string(), signingSecret: z.string().nullable() });
export type CreatedApiKeyDTO = z.infer<typeof CreatedApiKeyDTOSchema>;

/** The rotate answer: the DTO plus the new signing secret, returned this once; the previous secret stops working at once. */
export const RotatedApiKeySigningSecretDTOSchema = ApiKeyDTOSchema.extend({ signingSecret: z.string() });
export type RotatedApiKeySigningSecretDTO = z.infer<typeof RotatedApiKeySigningSecretDTOSchema>;
