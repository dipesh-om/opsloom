import { type BirthdayRule, flattenClauses } from '@wb/types';
import type { Transaction } from 'kysely';
import { isVisible } from '../../common/access/column-levels';
import type { RowAccessPort } from '../../common/access/row-access.port';
import { PlatformError } from '../../common/errors';
import type { TenantContext } from '../../common/request-context';
import type { DB } from '../../db/schema.generated';
import { validateMessage } from '../integrations/channels/sender.types';
import { validateClauses } from '../rows/query/params';
import type { TableCatalog } from './table-catalog';

// Q19: `settings.birthdayRule` is checked when it is saved. It only names columns of this table and ledger keys; the daily tick
// runs it as the system, so the saver must be able to read every column it names (an id they cannot read is not theirs to wire up).

const SCHEME_TYPES: ReadonlySet<string> = new Set(['text', 'single_select', 'link', 'status']);
const CONTACT_TYPES: ReadonlySet<string> = new Set(['phone', 'email', 'text']);
const NAME_TYPES: ReadonlySet<string> = new Set(['text']);

function bad(field: string, message: string, extra: (string | number)[] = []): never {
  throw new PlatformError('validation_failed', message, { issues: [{ path: ['settings', 'birthdayRule', field, ...extra], message }] });
}

export function validTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export async function assertBirthdayRule(
  deps: { catalog: TableCatalog; access: RowAccessPort },
  tx: Transaction<DB>,
  ctx: TenantContext,
  tableId: string,
  rule: BirthdayRule,
): Promise<void> {
  const meta = await deps.catalog.load(tx, tableId, { workspaceId: ctx.workspaceId });
  const access = await deps.access.effectiveAccess(ctx, tableId);
  const column = (field: string, key: string, types: ReadonlySet<string>) => {
    const c = meta.columnsByKey.get(key);
    if (!c || c.deletedAt !== null || c.isSystem) bad(field, `${key} is not a live column of this table`);
    if (!types.has(c.type)) bad(field, `a ${c.type} column cannot be used here`);
    if (!isVisible(access.columns, c.key) || Object.hasOwn(access.maskedColumns ?? {}, c.key)) bad(field, `you cannot read column ${c.key}`);
  };
  column('dobColumn', rule.dobColumn, new Set(['date']));
  column('schemeColumn', rule.schemeColumn, SCHEME_TYPES);
  column('contactColumn', rule.contactColumn, CONTACT_TYPES);
  if (rule.nameColumn !== undefined) column('nameColumn', rule.nameColumn, NAME_TYPES);
  if (rule.timezone !== undefined && !validTimezone(rule.timezone)) bad('timezone', `${rule.timezone} is not a timezone`);
  if (rule.eligible) {
    for (const { clause } of flattenClauses(rule.eligible)) {
      const c = meta.columnsByKey.get(clause.column);
      if (c && (c.isSystem || c.deletedAt !== null)) bad('eligible', `${c.key} is not a column that can be filtered on`);
      if (c && Object.hasOwn(access.maskedColumns ?? {}, c.key)) bad('eligible', `you cannot read column ${c.key}`);
    }
    try {
      validateClauses(meta, rule.eligible, access.columns);
    } catch (e) {
      bad('eligible', e instanceof Error ? e.message : 'invalid filter');
    }
  }
  for (const [key, s] of Object.entries(rule.schemes)) {
    // the per-channel checks the send would apply, so a rule that could never deliver is refused here (the worst name is 120 characters)
    const contactType = meta.columnsByKey.get(rule.contactColumn)?.type;
    const email = s.message.channel === 'email';
    if (contactType !== 'text' && contactType !== (email ? 'email' : 'phone')) bad('contactColumn', `a ${contactType} column cannot be the contact for ${s.message.channel}`);
    const names = (s.message.body.match(/\{\{\s*name\s*\}\}/g) ?? []).length;
    const why = validateMessage({ channel: s.message.channel, to: email ? 'a@example.com' : '+919000000015', ...(s.message.subject ? { subject: s.message.subject } : {}), body: s.message.body + 'x'.repeat(names * 120), idempotencyKey: 'check' });
    if (why) bad('schemes', why, [key, 'message']);
    // only {{rowId}} may be in the account: any other token would become one shared literal account for everybody
    if ((s.waiver.account.match(/\{\{[^}]*\}\}/g) ?? []).some((t) => !/^\{\{\s*rowId\s*\}\}$/.test(t))) bad('schemes', 'account may hold {{rowId}} and no other placeholder', [key, 'waiver', 'account']);
    // a template can never reach a system account (`@...`), whatever it renders
    for (const f of ['account', 'counterAccount'] as const) {
      const v = s.waiver[f];
      if (v.startsWith('@') && v.includes('{{')) bad('schemes', 'a templated account may not name a system account', [key, 'waiver', f]);
      if (f === 'counterAccount' && v.includes('{{')) bad('schemes', 'counterAccount is a fixed account key', [key, 'waiver', f]);
    }
    if (s.waiver.account === s.waiver.counterAccount) bad('schemes', 'the two accounts must differ', [key, 'waiver', 'counterAccount']);
  }
}
