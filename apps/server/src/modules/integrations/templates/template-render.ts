import { TEMPLATE_VARIABLE_RE, type TemplateChannel } from '@wb/types';
import { PlatformError } from '../../../common/errors';
import { BODY_MAX } from '../channels/sender.types';

const invalid = (path: string, message: string): PlatformError => new PlatformError('validation_failed', message, { issues: [{ path: [path], message }] });

/** A well-formed placeholder: `{{name}}`, spaces allowed inside the braces. */
const PLACEHOLDER = /\{\{\s*([^{}]*?)\s*\}\}/g;
/** Any `{{` or `}}` left once well-formed placeholders are removed is a typo or an unsupported construct. */
const STRAY = /\{\{|\}\}/;
/** Three braces in a row (`{{{x}}}`, a raw-HTML form elsewhere) are refused outright. */
const TRIPLE = /\{\{\{|\}\}\}/;

/** Control characters (line breaks included): never allowed in a rendered subject. */
// eslint-disable-next-line no-control-regex
const CONTROL = new RegExp('[\\u0000-\\u001f\\u007f\\u2028\\u2029]');

/** The distinct placeholder names in `subject` and `body`, first-seen order; any other `{{` is `422 validation_failed`. */
export function extractVariables(subject: string | null | undefined, body: string): string[] {
  const names: string[] = [];
  for (const [path, text] of [['subject', subject ?? ''], ['body', body]] as const) {
    for (const m of text.matchAll(PLACEHOLDER)) {
      const name = m[1]!;
      if (!TEMPLATE_VARIABLE_RE.test(name)) throw invalid(path, `placeholder "{{${name}}}" is not valid: use {{name}} with a lowercase name (letters, digits, underscores)`);
      if (!names.includes(name)) names.push(name);
    }
    if (TRIPLE.test(text) || STRAY.test(text.replace(PLACEHOLDER, ''))) throw invalid(path, 'a "{{" or "}}" is not part of a valid {{name}} placeholder');
  }
  return names;
}

export interface RenderableVersion {
  channel: TemplateChannel;
  subject: string | null;
  body: string;
  variables: readonly string[];
}

const SUBJECT_MAX = 998;
/** The longest a single variable value may be: no channel can carry more, and it bounds the work a request can cause. */
export const VALUE_MAX = BODY_MAX.email;

/**
 * Substitutes `text`, building the result piece by piece and stopping with a 422 the moment it would pass `limit`, so a
 * template full of placeholders and huge values never allocates more than `limit` characters.
 */
function substitute(text: string, vars: Readonly<Record<string, string | number | boolean>>, limit: number, path: string): string {
  const parts: string[] = [];
  let len = 0;
  let last = 0;
  const push = (piece: string): void => {
    len += piece.length;
    if (len > limit) throw invalid(path, `the rendered ${path} is longer than ${limit} characters`);
    parts.push(piece);
  };
  for (const m of text.matchAll(PLACEHOLDER)) {
    push(text.slice(last, m.index));
    push(String(vars[m[1]!]));
    last = m.index + m[0].length;
  }
  push(text.slice(last));
  return parts.join('');
}

/**
 * Substitutes every declared variable. Single pass (a value is never expanded again), every declared variable must be
 * supplied (`422` naming all that are missing), values are strings, numbers or booleans of at most `VALUE_MAX`
 * characters, the subject (998 characters) may carry no control character after substitution (header injection), an
 * email needs a subject, and the body obeys the sender's cap. Lengths are enforced while substituting.
 */
export function renderTemplate(v: RenderableVersion, vars: Readonly<Record<string, string | number | boolean>>): { subject: string | null; body: string } {
  const missing = v.variables.filter((n) => !Object.hasOwn(vars, n));
  if (missing.length > 0) throw new PlatformError('validation_failed', 'Invalid request', { issues: missing.map((n) => ({ path: ['variables', n], message: 'missing_variable' })) });
  for (const n of v.variables) if (String(vars[n]).length > VALUE_MAX) throw new PlatformError('validation_failed', 'Invalid request', { issues: [{ path: ['variables', n], message: `a value is longer than ${VALUE_MAX} characters` }] });
  const subject = v.subject === null ? null : substitute(v.subject, vars, SUBJECT_MAX, 'subject');
  if (v.channel === 'email' && (subject === null || subject.trim() === '')) throw invalid('subject', 'an email template needs a subject');
  if (subject !== null && CONTROL.test(subject)) throw invalid('subject', 'the rendered subject contains a line break or control character');
  return { subject, body: substitute(v.body, vars, BODY_MAX[v.channel], 'body') };
}
