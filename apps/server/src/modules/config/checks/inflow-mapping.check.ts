import type { Change } from '@wb/config-format';
import type { CheckFinding } from '@wb/types';
import type { PlanCheck } from '../plan/checks';
import { finding } from './finding';

/** The plan's own package pass names the one reference of an inflow mapping to a column the table lacks `unresolved_ref`; a plan reports it as `mapping_column_missing`. */
export const MAPPING_COLUMN_PATH = /^inflows\/[^/]+\/mapping\.yaml#mapping\.\d+\.column$/;
export const packageIssueCode = (code: string, path: string): string => (code === 'unresolved_ref' && MAPPING_COLUMN_PATH.test(path) ? 'mapping_column_missing' : code);

type Kind = 'text' | 'number' | 'boolean';

/** What a column of this type takes, as far as a mapping can tell (undefined: not judged here). `strict` is a text column the sync fills with a string only (a number is refused). */
const COLUMN_KIND: Record<string, { kind: Kind; strict?: boolean }> = {
  text: { kind: 'text' },
  long_text: { kind: 'text' },
  email: { kind: 'text', strict: true },
  url: { kind: 'text', strict: true },
  phone: { kind: 'text', strict: true },
  number: { kind: 'number' },
  currency: { kind: 'number' },
  checkbox: { kind: 'boolean' },
};

/** The sync's own number rule for a string (`asNumber` of the column types). */
const NUMBER_TEXT = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
/** A literal part that no number can contain (so a `cat` with one never gives a number). */
const NOT_NUMERIC_PART = /[^0-9.+\-eE]/;

const TEXT_OPS = new Set(['cat', 'substr']);
const NUMBER_OPS = new Set(['+', '-', '*', '/', '%', 'min', 'max']);
const BOOLEAN_OPS = new Set(['!', '!!', '==', '===', '!=', '!==', '<', '<=', '>', '>=', 'in']);

/** The kind of value a JsonLogic expression gives, when its outermost operation says so (undefined: not known, so not judged). */
export function expressionKind(e: unknown): Kind | undefined {
  if (typeof e === 'string') return 'text';
  if (typeof e === 'number') return 'number';
  if (typeof e === 'boolean') return 'boolean';
  if (e === null || typeof e !== 'object' || Array.isArray(e)) return undefined;
  const ops = Object.keys(e);
  if (ops.length !== 1) return undefined;
  const op = ops[0]!;
  if (TEXT_OPS.has(op)) return 'text';
  if (NUMBER_OPS.has(op)) return 'number';
  if (BOOLEAN_OPS.has(op)) return 'boolean';
  if (op === 'if') {
    const args = (e as Record<string, unknown>).if;
    if (!Array.isArray(args) || args.length < 3) return undefined;
    const branches = args.filter((_, n) => n % 2 === 1 || n === args.length - 1).map(expressionKind);
    return branches.every((b) => b !== undefined && b === branches[0]) ? branches[0] : undefined;
  }
  return undefined;
}

export type Fit = 'fits' | 'fails' | 'unsure';

/**
 * Whether what an expression gives is taken by a column of this type. `fails` only where the sync's own coercion certainly refuses it: a boolean anywhere but a
 * checkbox, anything but a boolean into a checkbox, a number into an email, url or phone column (only a text or long text column stringifies a number), and text into a
 * number column when the text is a literal that is not a number or a `cat` with a literal part no number can hold. Text from `substr`, a variable or a branch may well be
 * digits (the sync takes numeric strings), so it is `unsure`, never a blocker. An expression whose kind is not known is `fits` (not judged).
 */
export function expressionFit(expression: unknown, columnType: string): Fit {
  const got = expressionKind(expression);
  const want = COLUMN_KIND[columnType];
  if (got === undefined || want === undefined) return 'fits';
  if (want.kind === 'boolean') return got === 'boolean' ? 'fits' : 'fails';
  if (got === 'boolean') return 'fails';
  if (want.kind === 'text') return got === 'text' || !want.strict ? 'fits' : 'fails';
  if (got === 'number') return 'fits';
  // text into a number column
  if (typeof expression === 'string') return NUMBER_TEXT.test(expression) ? 'fits' : 'fails';
  const cat = (expression as { cat?: unknown }).cat;
  if (Array.isArray(cat) && cat.some((p) => typeof p === 'string' && NOT_NUMERIC_PART.test(p))) return 'fails';
  return 'unsure';
}

/**
 * Each inflow the plan adds or changes: every mapping must write to a column the sync's table has (`mapping_column_missing`) and what an expression transform
 * produces must fit that column (`mapping_type_mismatch`, see `expressionFit`: a blocker where the sync certainly refuses the value, a warning where it may). A source
 * path with no transform is judged by the sync's own save (it knows the stream's record schema); a function or rule transform by its own output type. The blockers are
 * facts of the package (check `inflow_mapping`, never acceptable). Paths and indexes only: no value.
 *
 * `mapping_column_missing` is also what the plan's own package pass reports first (it stops the plan, see `packageIssueCode`), so the branch below is the defence behind it
 * for a desired model that differs from the parsed one; no real plan reaches it, and `inflow-mapping.check.spec.ts` runs it directly.
 */
export const inflowMappingCheck: PlanCheck = {
  name: 'inflow_mapping',
  async run(i) {
    const out: CheckFinding[] = [];
    for (const c of i.changes as Change[]) {
      if (c.kind !== 'inflow' || (c.op !== 'add' && c.op !== 'change' && c.op !== 'rename')) continue;
      const flow = i.desired.inflows[c.key];
      const columns = i.desired.tables[flow?.sync.table ?? '']?.table.columns;
      if (!flow || !columns) continue; // a missing table is an unresolved reference
      flow.mapping.mapping.forEach((m, n) => {
        const col = columns.find((x) => x.key === m.column);
        if (!col) {
          out.push(finding('inflow_mapping', 'blocks', c.id, 'mapping_column_missing', `mapping[${n}] writes to a column the table ${flow.sync.table} does not have`, 1, [`mapping[${n}]`]));
          return;
        }
        if (m.matchBy !== undefined && flow.sync.trigger === 'webhook') {
          out.push(finding('inflow_mapping', 'blocks', c.id, 'match_by_webhook', `mapping[${n}] matches by a column, which a webhook sync cannot do`, 1, [`mapping[${n}]`]));
        } else if (m.matchBy !== undefined) {
          const linkTable = col.link?.table;
          const target = linkTable === undefined ? undefined : i.desired.tables[linkTable]?.table.columns.find((x) => x.key === m.matchBy);
          if (col.type !== 'link' || linkTable === undefined) out.push(finding('inflow_mapping', 'blocks', c.id, 'match_by_not_link', `mapping[${n}] matches by a column, but ${m.column} is not a link column`, 1, [`mapping[${n}]`]));
          else if (!target) out.push(finding('inflow_mapping', 'blocks', c.id, 'match_by_column_missing', `mapping[${n}] matches by a column the table ${linkTable} does not have`, 1, [`mapping[${n}]`]));
          else if (target.unique !== true) out.push(finding('inflow_mapping', 'blocks', c.id, 'match_by_not_unique', `mapping[${n}] matches by ${m.matchBy}, which is not a unique column of ${linkTable}`, 1, [`mapping[${n}]`]));
        }
        const tf = m.transform as { expression?: unknown } | undefined;
        if (tf === undefined || !('expression' in tf)) return;
        const fit = expressionFit(tf.expression, col.type);
        if (fit === 'fails') out.push(finding('inflow_mapping', 'blocks', c.id, 'mapping_type_mismatch', `mapping[${n}] produces ${expressionKind(tf.expression)} for column ${m.column} (${col.type}), which the sync refuses`, 1, [`mapping[${n}]`]));
        else if (fit === 'unsure') out.push(finding('inflow_mapping', 'warns', c.id, 'mapping_type_mismatch', `mapping[${n}] produces text for column ${m.column} (${col.type}); records whose text is not a number are refused by the sync`, 1, [`mapping[${n}]`]));
      });
    }
    return out;
  },
};
