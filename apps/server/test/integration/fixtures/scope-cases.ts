// Track K Task 9. ≥24 row-scope cases proven equal (compiled SQL vs the canonical `evalScope`) against the
// "orders" fixture table built by `access_scopes_sql.int-spec.ts` (region single_select, amount number, due date,
// tags multi_select, owner member, vendor link → vendors(owner member), approved checkbox, status column stage).
// Reused by Task 13 (explain) and Track B.
//
// Every literal here is one the int-spec's row generator actually produces (same region/tag/stage vocabulary, the
// same SEED user ids for created_by/owner/assignees), so a case's expected result is never vacuously empty by
// accident — only "false"/"none" are meant to match nothing. `scope: null` means "no predicate" (spec: null/true
// scope = all rows); the int-spec runner skips `compileScope` for it and passes it straight to `evalScope`, which
// treats null the same way (`evaluate.ts`'s documented contract) even though the frozen `JsonLogic` type itself is
// `Record<string, unknown> | boolean` (no null) — `ScopeCase.scope` is typed slightly wider to carry it.
import type { JsonLogic } from '@wb/types';
import type { Actor } from '../../../src/common/request-context';
import { SEED } from '../../support/tokens';

export interface ScopeCase {
  name: string;
  scope: JsonLogic | null;
  actor: Partial<Actor>;
}

const U = SEED.users;

export const SCOPE_CASES: ScopeCase[] = [
  { name: 'null scope matches every row', scope: null, actor: { userId: U.carol } },
  { name: 'true scope matches every row', scope: true, actor: { userId: U.carol } },
  { name: 'false scope matches no row', scope: false, actor: { userId: U.carol } },
  {
    name: 'created by me',
    scope: { '==': [{ var: 'row.created_by' }, { var: 'actor.id' }] },
    actor: { userId: U.dave },
  },
  {
    name: 'assigned to me',
    scope: { in: [{ var: 'actor.id' }, { var: 'row.assignees' }] },
    actor: { userId: U.bob },
  },
  {
    name: 'not assigned to me (negated "in")',
    scope: { '!': [{ in: [{ var: 'actor.id' }, { var: 'row.assignees' }] }] },
    actor: { userId: U.bob },
  },
  {
    name: 'my region: an actor with the attribute matches only their region',
    scope: { '==': [{ var: 'row.region' }, { var: 'actor.attributes.region' }] },
    actor: { userId: U.erin, attributes: { region: 'south' } },
  },
  {
    name: 'my region: an actor without the attribute never matches (Review Focus 1)',
    scope: { '==': [{ var: 'row.region' }, { var: 'actor.attributes.region' }] },
    actor: { userId: U.carol, attributes: {} },
  },
  {
    name: 'amount greater than a literal (nulls never match)',
    scope: { '>': [{ var: 'row.amount' }, 100] },
    actor: { userId: U.carol },
  },
  {
    name: 'amount less than a literal (nulls never match)',
    scope: { '<': [{ var: 'row.amount' }, 50] },
    actor: { userId: U.carol },
  },
  {
    name: 'amount between two literals (3-operand ordering)',
    scope: { '<=': [50, { var: 'row.amount' }, 300] },
    actor: { userId: U.carol },
  },
  {
    name: 'region in a literal list',
    scope: { in: [{ var: 'row.region' }, ['south']] },
    actor: { userId: U.carol },
  },
  {
    name: 'status column state in a literal list',
    scope: { in: [{ var: 'row._status.stage' }, ['new', 'review']] },
    actor: { userId: U.carol },
  },
  {
    name: 'status column equals a literal',
    scope: { '==': [{ var: 'row._status.stage' }, 'done'] },
    actor: { userId: U.carol },
  },
  {
    name: 'multi_select membership (in)',
    scope: { in: ['urgent', { var: 'row.tags' }] },
    actor: { userId: U.carol },
  },
  {
    name: 'link traversal: the vendor is owned by me',
    scope: { '==': [{ var: 'row.vendor.owner' }, { var: 'actor.id' }] },
    actor: { userId: U.alice },
  },
  {
    name: 'owner (member column) is me',
    scope: { '==': [{ var: 'row.owner' }, { var: 'actor.id' }] },
    actor: { userId: U.erin },
  },
  {
    name: 'negation of a null-matching clause uses three-valued "is not true"',
    scope: { '!': [{ '==': [{ var: 'row.region' }, 'north'] }] },
    actor: { userId: U.carol },
  },
  {
    name: 'and/or nesting three deep',
    scope: {
      and: [
        { '==': [{ var: 'row.approved' }, true] },
        {
          or: [
            { '==': [{ var: 'row.region' }, 'north'] },
            { and: [{ '>': [{ var: 'row.amount' }, 100] }, { '!=': [{ var: 'row._status.stage' }, 'done'] }] },
          ],
        },
      ],
    },
    actor: { userId: U.carol },
  },
  {
    name: 'actor role literal: holding the role matches every row',
    scope: { in: ['approver', { var: 'actor.roles' }] },
    actor: { userId: U.erin, roles: ['member', 'approver'] },
  },
  {
    name: 'actor role literal: not holding the role matches no row',
    scope: { in: ['approver', { var: 'actor.roles' }] },
    actor: { userId: U.carol, roles: ['member'] },
  },
  {
    name: 'date comparison',
    scope: { '<': [{ var: 'row.due' }, '2026-06-01'] },
    actor: { userId: U.carol },
  },
  {
    name: 'date between two literals (3-operand ordering)',
    scope: { '<=': ['2026-01-01', { var: 'row.due' }, '2026-12-31'] },
    actor: { userId: U.carol },
  },
  {
    name: '!= a literal includes null rows (is distinct from)',
    scope: { '!=': [{ var: 'row._status.stage' }, 'done'] },
    actor: { userId: U.carol },
  },
  {
    name: 'text ordering on a single_select column (collate "C")',
    scope: { '<': [{ var: 'row.region' }, 'south'] },
    actor: { userId: U.carol },
  },
  {
    name: 'region is null (literal null on the equality)',
    scope: { '==': [{ var: 'row.region' }, null] },
    actor: { userId: U.carol },
  },
  {
    name: 'checkbox column standalone (boolean position)',
    scope: { var: 'row.approved' },
    actor: { userId: U.carol },
  },
];
