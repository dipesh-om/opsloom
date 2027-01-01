import type { PipeTransform } from '@nestjs/common';
import { PlatformError } from '../../common/errors';

const isPlainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Runs before the zod pipe on bodies with a base `role` (`UpdateMemberRequest`, `CreateInvitationsRequest`): the frozen
 * DTOs admit only `admin|member`, so zod alone would answer `validation_failed` for `role: 'owner'`; the spec wants
 * 422 `owner_role` (nobody becomes owner except through ownership transfer).
 */
export class RefuseOwnerRolePipe implements PipeTransform<unknown, unknown> {
  transform(value: unknown): unknown {
    if (isPlainObject(value) && value.role === 'owner') {
      throw new PlatformError('owner_role', 'Nobody becomes owner this way; transfer ownership instead.', { field: 'role' });
    }
    return value;
  }
}

/**
 * Keeps only `keys` of an object body (anything else passes through untouched for the zod pipe to refuse). Used by
 * `PATCH /v1/profile`, whose contract ignores fields other than the three it updates; the strict schema then parses the rest.
 */
export class PickKeysPipe implements PipeTransform<unknown, unknown> {
  constructor(private readonly keys: readonly string[]) {}

  transform(value: unknown): unknown {
    if (!isPlainObject(value)) return value;
    return Object.fromEntries(Object.entries(value).filter(([k]) => this.keys.includes(k)));
  }
}

/** Most emails one `POST …/invitations` accepts (after trim, lower-case and de-duplication; v2's limit). */
export const MAX_INVITE_EMAILS = 50;

/**
 * Runs before the zod pipe on `CreateInvitationsRequest`: trims and lower-cases every string in `emails` and drops
 * duplicates (first occurrence wins). Non-string entries pass through for zod to refuse.
 */
export class NormalizeInviteEmailsPipe implements PipeTransform<unknown, unknown> {
  transform(value: unknown): unknown {
    if (!isPlainObject(value) || !Array.isArray(value.emails)) return value;
    const seen = new Set<string>();
    const emails: unknown[] = [];
    for (const e of value.emails) {
      if (typeof e !== 'string') {
        emails.push(e);
        continue;
      }
      const n = e.trim().toLowerCase();
      if (!seen.has(n)) {
        seen.add(n);
        emails.push(n);
      }
    }
    return { ...value, emails };
  }
}
