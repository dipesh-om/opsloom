// Shared by the printer and the parser: which names are operators, and the words for the two operators whose JSON name
// is not an identifier.
import { LOGIC_OPERATORS_V2 } from '../eval/evaluate.ts';

let known: Set<string> | undefined;
/** An allowlisted operator (`rule` too, which Task 10 adds to the evaluator). Looked up lazily: evaluate.ts imports the printer. */
export const isOperator = (name: string): boolean => (known ??= new Set([...LOGIC_OPERATORS_V2, 'rule'])).has(name);

/** Call-syntax words for operators that have no identifier-shaped name of their own. */
export const CALL_ALIASES: Readonly<Record<string, string>> = { '!!': 'truthy', '?:': 'ternary' };
export const ALIAS_TARGETS: Readonly<Record<string, string>> = { truthy: '!!', ternary: '?:' };

export const KEYWORDS: ReadonlySet<string> = new Set(['true', 'false', 'null', 'and', 'or', 'not', 'in']);
export const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** A dotted path that reads back as one `var`: `a`, `a.b.0`. */
export const BARE_PATH = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)*$/;
