// Strict mode (spec §4.3): named rules and calculated-column formulas. A missing required input, a type mismatch or a
// division by zero is an error, never a silent empty or 0. Legacy mode never reaches this file.
import type { RuleInputDecl } from '@wb/types';
import { Dec } from '../decimal.ts';
import { resolvePath } from './paths.ts';
import { isNumber, type EvalCtx, POISON } from './values.ts';

type Fail = EvalCtx['fail'];
export interface StrictHooks {
  num: EvalCtx['num'];
  bad: EvalCtx['bad'];
  divZero: EvalCtx['divZero'];
  input: EvalCtx['input'];
  mismatch: EvalCtx['mismatch'];
}

const has = Object.prototype.hasOwnProperty;
const isEmpty = (v: unknown) => v === null || v === undefined;
/** What `<` and friends can order in strict mode: numbers and texts (dates are text); empty compares as false. */
const orderable = (v: unknown) => isEmpty(v) || isNumber(v) || typeof v === 'string';

export function strictHooks(fail: Fail, inputs: Record<string, RuleInputDecl> | undefined): StrictHooks {
  return {
    num(v, path) {
      if (isNumber(v)) return Dec.from(v as number | Dec);
      fail('type_mismatch', `Expected a number, got ${v === null || v === undefined ? 'nothing' : typeof v === 'object' ? 'a list or record' : typeof v}.`, path);
      return null;
    },
    bad: () => POISON,
    divZero: (path) => fail('division_by_zero', 'Division by zero.', path),
    mismatch(a, b, path, ordering) {
      if ((isNumber(a) && typeof b === 'string') || (typeof a === 'string' && isNumber(b))) {
        fail('type_mismatch', 'A number cannot be compared with a text.', path);
        return true;
      }
      if (ordering && (!orderable(a) || !orderable(b))) {
        fail('type_mismatch', 'Only numbers, texts and dates can be ordered.', path);
        return true;
      }
      return false;
    },
    // A var that names a declared input which is missing. `undefined` hands the lookup back to the legacy path.
    input(path, name, data, scoped, hasDefault) {
      if (scoped || inputs === undefined || hasDefault) return undefined;
      const trimmed = name.trim().replace(/^\$\./, '');
      const seg = trimmed.split('.')[0];
      if (!has.call(inputs, seg)) return undefined;
      if (!isEmpty(resolvePath(data, trimmed))) return undefined;
      const decl = inputs[seg];
      if (!isEmpty(resolvePath(data, seg))) return undefined; // the input is there, only the nested part is missing
      if (decl.default !== undefined) {
        // The default stands for the whole input, so a nested path reads into it.
        const v = seg === trimmed ? decl.default : resolvePath(decl.default, trimmed.slice(seg.length + 1));
        return v === undefined ? null : v;
      }
      if (decl.required) return fail('missing_input', `Missing required input "${seg}".`, path);
      return undefined;
    },
  };
}
