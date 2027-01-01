import { parseDocument, visit } from 'yaml';
import type { Issue } from './canonical.ts';
import { splitCsv } from './csv.ts';
import type { PackageFiles } from './model.ts';
import { NAME_RE } from './schemas/common.ts';

const ENTROPY_MIN_LENGTH = 20;
const ENTROPY_MIN_BITS = 4.0;
/** A mixed-case, digit-bearing base64-like token shorter than this is judged by the lower floor: 20 random characters rarely reach 4.0 bits. */
const SHORT_TOKEN_LENGTH = 32;
const SHORT_TOKEN_MIN_BITS = 3.3;
const HEX_MIN_LENGTH = 32;
/** A string longer than this is not scanned (the scan stays linear and bounded); it is reported instead, so nothing passes unchecked. */
const MAX_SCAN_LENGTH = 64 * 1024;
const MAX_NESTING = 64;
/** Known credential prefixes; a token must be longer than the prefix by this much to count (`sk_` alone is not a key). */
const PEM_PREFIX = ['-----', 'BEGIN'].join('');
const PREFIXES = ['sk_', 'rk_', 'AKIA', 'ghp_', 'xox', PEM_PREFIX];
const PREFIX_MIN_EXTRA = 8;
/** A hex string under a field with one of these names is a digest, not a key. */
const HASH_FIELD_RE = /(hash|digest|checksum|etag|sha\d*|commit)$/;

/**
 * Fields (or anything under them) where a literal credential would sit.
 * - `auth`: `auth`, `authorization`, and leaves named like a credential (`password`, `token`, `apiKey`, `api_key`, `privateKey`, `clientSecret`, `credentials`, `bearer`), also in snake_case; also connector `authConfig` and an inflow connection `config`;
 * - `headers`: `headers` and `...Headers`; `url`: `url` and `...Url`;
 * - `fields`: an operation's `query` and `body`, where a leaf named like a credential (any `...key`, too) or valued like one is flagged.
 */
type Family = 'auth' | 'headers' | 'url' | 'fields';
/** Lower-case, without `_` and `-`: `api_key`, `apiKey` and `API-KEY` are one name. */
const norm = (key: string): string => key.toLowerCase().replace(/[_-]/g, '');
/** Structural keys under `auth` that hold a kind or a name, never a credential. */
const AUTH_STRUCTURAL = new Set(['type', 'scheme', 'kind', 'in', 'name', 'location', 'prefix', 'method', 'header', 'headername', 'queryparam', 'mode']);
/** `headerName`, `keyName`, `name`, `in`, `type`...: they name a place or a kind, they are not the credential. */
const isNameKey = (key: string): boolean => AUTH_STRUCTURAL.has(norm(key)) || norm(key).endsWith('name');
/** Credential words: a part of a name equal to one, or ending in one (`clientSecret`, `accessToken`, `dbPassword`), marks a credential. */
const CREDENTIAL_WORDS = ['secret', 'token', 'password', 'passwd', 'credential', 'credentials', 'bearer', 'apikey'];
/** Short words that count only as a whole part: `pass` and `pwd`, never `passenger`, `bypass`, `compass`. */
const CREDENTIAL_WHOLE_WORDS = new Set(['pass', 'pwd']);
/** `api_key`, `privateKey`, `serviceAccountKey`: a key word joined to what it is the key of. A bare `key` and `monkey` do not count. */
const CREDENTIAL_KEY_COMPOUND_RE = /(api|private|access|secret|signing|serviceaccount|encryption|auth)key/;
/** The parts of a name, split on `_ - .` and camelCase boundaries, lower-cased. */
const nameParts = (key: string): string[] => key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter((p) => p !== '');
const isCredentialLeaf = (key: string): boolean =>
  !isNameKey(key) && (nameParts(key).some((p) => CREDENTIAL_WHOLE_WORDS.has(p) || CREDENTIAL_WORDS.some((w) => p.endsWith(w))) || CREDENTIAL_KEY_COMPOUND_RE.test(norm(key)));
/** In an operation's `query` or `body`: `api_key`, `appKey`, ... but not a bare `key`. */
const isKeyLeaf = (key: string): boolean => !isNameKey(key) && (isCredentialLeaf(key) || /.key$/.test(norm(key)));
function familyOf(key: string): Family | undefined {
  const k = norm(key);
  if (k === 'headers' || k.endsWith('headers')) return 'headers';
  if (k === 'url' || k.endsWith('url')) return 'url';
  if (k === 'auth' || k === 'authorization' || isCredentialLeaf(key)) return 'auth';
  return undefined;
}
/** Families that depend on where a field sits: the blobs of a connector, an operation and an inflow connection. */
function blobFamily(file: string, at: (string | number)[], key: string): Family | undefined {
  if (at.length > 0) return undefined;
  if (/^connectors\/[^/]+\/connector\.yaml$/.test(file) && key === 'authConfig') return 'auth';
  if (/^inflows\/[^/]+\/connection\.yaml$/.test(file) && key === 'config') return 'auth';
  if (/^connectors\/[^/]+\/operations\/[^/]+\.yaml$/.test(file) && (key === 'query' || key === 'body')) return 'fields';
  return undefined;
}
const CREDENTIAL_NAME_RE = /auth|key|token|secret|password|passwd|cookie|signature|credential/i;
const CREDENTIAL_VALUE_RE = /^\s*(bearer|basic|token|digest)\s+\S+/i;
/** Parts of a query-parameter name that mark a credential. */
const SENSITIVE_QUERY_PARTS = ['key', 'token', 'secret', 'password', 'passwd', 'signature', 'auth', 'credential'];
/** Names in a `;`-separated connection string that hold a credential (after lower-casing and dropping spaces, `_` and `-`). */
const CONNECTION_CREDENTIAL_NAMES = new Set(['password', 'pwd', 'accountkey', 'sharedaccesskey', 'sharedaccesssignature', 'secret', 'clientsecret', 'apikey', 'token', 'accesskey', 'secretkey']);

/**
 * `${NAME}` (set per environment) and `{{path}}` (a template filled at run time; the path is `ident(.ident|[n])*`, nothing else).
 * A `{{...}}` whose parts look like a random token is not a placeholder: a credential does not become safe by putting it in braces.
 */
const IDENT = '[A-Za-z_][A-Za-z0-9_-]*';
const PLACEHOLDER_RE = new RegExp(`\\$\\{[A-Z][A-Z0-9_]{0,63}\\}|\\{\\{\\s?${IDENT}(?:\\.${IDENT}|\\[\\d+\\])*\\s?\\}\\}`, 'g');
/** The roots a `{{path}}` can start with in the platform's templates (operation inputs, the row, the run, the actor, the payload, calls, transforms, effects, `now`). */
const TEMPLATE_ROOTS = new Set(['inputs', 'input', 'row', 'run', 'actor', 'payload', 'effects', 'calls', 'transforms', 'now']);
/** The parts of a `{{path}}`, with the braces and the separators taken off. */
const holderParts = (m: string): string[] => m.slice(2, -2).trim().split(/[.[\]]+/).filter((p) => p !== '');
/** Random-looking: one part of 20 or more characters that is secret-like, or the parts taken together (`{{k9Fq2x.W4yH6j}}`). */
const holderIsRandom = (m: string): boolean => {
  if (!m.startsWith('{{')) return false;
  const parts = holderParts(m);
  return parts.some((seg) => seg.length >= ENTROPY_MIN_LENGTH && tokenSecret(seg, false) !== undefined) || (parts.length > 1 && tokenSecret(parts.join(''), false) !== undefined);
};
/** `strict`: in a credential field a `{{path}}` counts only when its root is a template root. */
const isPlaceholder = (m: string, strict: boolean): boolean => !holderIsRandom(m) && (!strict || !m.startsWith('{{') || TEMPLATE_ROOTS.has(holderParts(m)[0] ?? ''));
/** The string with each placeholder replaced by `by`. */
const fillPlaceholders = (s: string, by: string, strict = false): string => s.replace(PLACEHOLDER_RE, (m) => (isPlaceholder(m, strict) ? by : m));
const withoutPlaceholders = (s: string, strict = false): string => fillPlaceholders(s, '', strict);
const isOnlyPlaceholders = (s: string, strict = false): boolean => /^(bearer|basic|token)?\s*$/i.test(withoutPlaceholders(s, strict));

/** Shannon entropy in bits per character. */
export function entropy(s: string): number {
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const n of counts.values()) h -= (n / s.length) * Math.log2(n / s.length);
  return h;
}

/** An identifier or a URL or a path expression: names things, carries no secret. Digits only in short runs, so a random mixed string never passes. */
const SNAKE_RE = /^[a-z]+\d{0,2}(_([a-z]+\d{0,2}|\d{1,4}))*$/;
const CAMEL_RE = /^([a-z]+|[A-Z])([A-Z][a-z]{2,})+$|^([A-Z][a-z]{2,})+$/;
const SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i;
function isUrl(t: string): boolean {
  if (!SCHEME_RE.test(t) || /\s/.test(t)) return false;
  try {
    new URL(t);
    return true;
  } catch {
    return false;
  }
}
/** Tokens the entropy rule does not apply to: URLs (their credentials are checked separately), JSONPath, identifiers. (`{{...}}` templates are blanked before.) */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A hump with a single lower-case letter (`functionId`) is a name too, but only inside a path-like token, never alone. */
const LOOSE_CAMEL_RE = /^[a-z]+([A-Z][a-z]*)*$|^[A-Z][a-z]+([A-Z][a-z]*)*$/;
/** A file path, a dotted path or an object id (`tables/car/table.yaml`, `column:car.hub`, `a.b[0].c`): every part between separators is a name or a number. */
function isPathLike(t: string): boolean {
  const parts = t.split(/[/\\.:[\]<>(),#?&|*`-]+/).filter((x) => x !== '');
  if (parts.length < 2) return false;
  return parts.every((x) => SNAKE_RE.test(x) || CAMEL_RE.test(x) || LOOSE_CAMEL_RE.test(x) || /^\d+$/.test(x));
}
const isNameLike = (t: string): boolean => isUrl(t) || t.startsWith('$.') || UUID_RE.test(t) || SNAKE_RE.test(t) || CAMEL_RE.test(t) || isPathLike(t);
const isHex = (t: string): boolean => /^[0-9a-fA-F]+$/.test(t);
const isBase64Mixed = (t: string): boolean => /^[A-Za-z0-9+/_=-]+$/.test(t) && /[a-z]/.test(t) && /[A-Z]/.test(t) && /\d/.test(t);

/** Why one token is secret-like, or `undefined`. `hashy`: the field holds a digest, so hex and entropy do not count. */
function tokenSecret(t: string, hashy: boolean, entropyOn = true): string | undefined {
  for (const p of PREFIXES) if (t.startsWith(p) && (p === PEM_PREFIX || t.length >= p.length + PREFIX_MIN_EXTRA)) return `starts like a credential (${p}...)`;
  if (hashy) return undefined;
  const hex = t.startsWith('0x') || t.startsWith('0X') ? t.slice(2) : t;
  if (hex.length >= HEX_MIN_LENGTH && isHex(hex)) return `a ${t.length}-character hex string`;
  if (!entropyOn || t.length < ENTROPY_MIN_LENGTH || isNameLike(t)) return undefined;
  const bits = t.length < SHORT_TOKEN_LENGTH && isBase64Mixed(t) ? SHORT_TOKEN_MIN_BITS : ENTROPY_MIN_BITS;
  return entropy(t) >= bits ? `a ${t.length}-character high-entropy string` : undefined;
}

/** Characters that also end a token for the key, hex and prefix checks. */
const TOKEN_SEPARATORS = /[;=:"',{}()]/;
const TOKEN_SEPARATORS_G = /[;=:"',{}()]+/;

/** The token without the brackets, quotes and punctuation around it (two plain loops: linear). */
function trimToken(token: string): string {
  const lead = '("\'`[{';
  const trail = ')"\'`]},;:.';
  let a = 0;
  let b = token.length;
  while (a < b && lead.includes(token[a]!)) a++;
  while (b > a && trail.includes(token[b - 1]!)) b--;
  return token.slice(a, b);
}

/** True when a query string (or any `?a=b&c=d;e=f` text) has a literal value on a credential-named parameter. Linear: one split, then plain string tests. */
function queryCredential(s: string): boolean {
  const hash = s.indexOf('#');
  const segments = (hash < 0 ? s : s.slice(0, hash)).split(/[?&;]/);
  for (let i = 1; i < segments.length; i++) {
    const seg = segments[i]!;
    const eq = seg.indexOf('=');
    if (eq <= 0) continue;
    const name = seg.slice(0, eq).toLowerCase();
    const value = seg.slice(eq + 1);
    if (value !== '' && SENSITIVE_QUERY_PARTS.some((p) => name.includes(p)) && !isOnlyPlaceholders(value)) return true;
  }
  return false;
}

/** True when a url carries a password (or a token) in its user part. The url may start anywhere in the token. */
function userinfoCredential(s: string): boolean {
  let from = 0;
  for (;;) {
    const sep = s.indexOf('://', from);
    if (sep < 0) return false;
    from = sep + 3;
    let a = sep;
    while (a > 0 && /[a-z0-9+.-]/i.test(s[a - 1]!)) a--;
    if (a === sep || !/[a-z]/i.test(s[a]!)) continue;
    let end = from;
    while (end < s.length && !'/?#'.includes(s[end]!)) end++;
    const authority = s.slice(from, end);
    const at = authority.lastIndexOf('@');
    if (at < 0) continue;
    const userinfo = authority.slice(0, at);
    const colon = userinfo.indexOf(':');
    if (colon >= 0 ? !isOnlyPlaceholders(userinfo.slice(colon + 1)) : userinfo.length >= PREFIX_MIN_EXTRA && !isOnlyPlaceholders(userinfo) && tokenSecret(userinfo, false) !== undefined) return true;
  }
}

/**
 * The ranges of a string that are credential slots of a URL: the user part of an authority (`user:pass@`) and the value of a credential-named
 * query parameter (`?token=...`, `;key=...`). Placeholder resolution leaves a `${NAME}` inside one of them alone. Linear in the string: every search stays inside its own segment. The ranges are sorted and do not overlap.
 */
export function credentialSlots(s: string): [number, number][] {
  const slots: [number, number][] = [];
  let from = 0;
  for (;;) {
    const sep = s.indexOf('://', from);
    if (sep < 0) break;
    from = sep + 3;
    let end = from;
    while (end < s.length && !'/?#'.includes(s[end]!)) end++;
    const at = s.slice(from, end).lastIndexOf('@'); // only inside the authority: a search back past `from` would make many `://` quadratic
    if (at >= 0) slots.push([from, from + at]);
  }
  const hash = s.indexOf('#');
  const limit = hash < 0 ? s.length : hash;
  let start = -1;
  for (let i = 0; i <= limit; i++) {
    if (i === limit || s[i] === '?' || s[i] === '&' || s[i] === ';') {
      if (start >= 0) {
        const seg = s.slice(start, i);
        const eq = seg.indexOf('=');
        if (eq > 0) {
          const name = seg.slice(0, eq).toLowerCase();
          if (SENSITIVE_QUERY_PARTS.some((p) => name.includes(p))) slots.push([start + eq + 1, i]);
        }
      }
      start = i + 1;
    }
  }
  // sorted and merged, so a caller can walk them with one moving index
  slots.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const sl of slots) {
    const last = merged[merged.length - 1];
    if (last && sl[0] <= last[1]) last[1] = Math.max(last[1], sl[1]);
    else merged.push([sl[0], sl[1]]);
  }
  return merged;
}

/** True when a url carries a password in its user part, or a literal in a credential-named query parameter. */
const urlCredential = (s: string): boolean => userinfoCredential(s) || queryCredential(s);

/** True for a connection string: `;`-separated `name=value` parts, one of them a credential name with a literal value. */
function connectionStringCredential(s: string): boolean {
  if (!s.includes(';') || !s.includes('=')) return false;
  for (const seg of s.split(';')) {
    const eq = seg.indexOf('=');
    if (eq <= 0) continue;
    const name = seg.slice(0, eq).toLowerCase().replace(/[\s_-]/g, '');
    const value = seg.slice(eq + 1).trim().replace(/^["']+|["']+$/g, '');
    if (CONNECTION_CREDENTIAL_NAMES.has(name) && value !== '' && !isOnlyPlaceholders(value)) return true;
  }
  return false;
}

/** A name (`hub_code`, `Customer.registrationNumber`) or an upper-case constant (`BLR_NORTH_01`). */
const SCREAMING_RE = /^[A-Z]+\d{0,2}(_([A-Z]+\d{0,2}|\d{1,4}))*$/;
const isNameOrConstant = (p: string): boolean => isNameLike(p) || SCREAMING_RE.test(p);
/**
 * `name=value` where the name is a plain name, not a credential name, and the value is a name, a constant or short enough (10 characters) that
 * a random string would not pass for prose: `status=PENDING_APPROVAL_FROM_MANAGER`, `Customer.id=DL01AB1234` (PQ-G25). Anything else, such as a
 * credential name on the left, a random value, or several `=`, keeps the whole-token check.
 */
function isNamePair(t: string): boolean {
  const parts = t.split('=');
  if (parts.length !== 2) return false;
  const [name, value] = parts as [string, string];
  return isNameOrConstant(name) && !CREDENTIAL_NAME_RE.test(name) && (isNameOrConstant(value) || value.length <= 10);
}

/** Why a string is secret-like, or `undefined`: a connection string, or any token that is a key, a high-entropy string, or a url with a credential. The reason never quotes the string. */
function textIssue(s: string, hashy: boolean): string | undefined {
  const text = fillPlaceholders(s, ' ');
  if (connectionStringCredential(text)) return 'a connection string with a literal credential';
  for (const token of text.split(/\s+/)) {
    const t = trimToken(token);
    if (t === '') continue;
    if (t.includes('://') && userinfoCredential(t)) return 'a url with a credential in its user part';
    if (t.includes('?') && t.includes('=') && queryCredential(t)) return 'a url with a credential in its query string';
    // a connection string (`;`) and a `name=VALUE` pair of names and constants are judged part by part: prose such as `status=PENDING_APPROVAL_FROM_MANAGER` is no 36-character secret
    const whole = t.includes(';') || isNamePair(t) ? undefined : tokenSecret(t, hashy);
    if (whole !== undefined) return whole;
    // `; = : " ' , { } ( )` also end a token: `DB=<key>`, `{"k":"<key>"}`, `f(<key>)`. The parts of a name or a url are not judged by entropy.
    if (TOKEN_SEPARATORS.test(t)) {
      const entropyOn = !isNameLike(t);
      for (const part of t.split(TOKEN_SEPARATORS_G)) {
        const why = part === '' ? undefined : tokenSecret(part, hashy, entropyOn);
        if (why !== undefined) return why;
      }
    }
  }
  return undefined;
}

/** True when a string in a credential field is a literal rather than a placeholder. */
function literalCredential(family: Family, leafKey: string, s: string): boolean {
  if (s === '' || isOnlyPlaceholders(s, true)) return false;
  if (family === 'auth') return !isNameKey(leafKey);
  const bare = withoutPlaceholders(s, true);
  if (family === 'headers') return CREDENTIAL_NAME_RE.test(leafKey) || CREDENTIAL_VALUE_RE.test(bare);
  if (family === 'fields') return isKeyLeaf(leafKey) || CREDENTIAL_VALUE_RE.test(bare);
  return urlCredential(s);
}

/** `{secret: NAME}`: the one way a secret appears in a file. */
const isSecretRef = (v: unknown): boolean => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 1 && typeof (v as Record<string, unknown>).secret === 'string' && NAME_RE.test((v as Record<string, string>).secret);

const REGEX_AFTER_WORD = new Set(['return', 'typeof', 'case', 'in', 'of', 'delete', 'void', 'throw', 'else', 'do', 'new', 'instanceof', 'yield', 'await']);
/** True when a `/` after this token starts a regular expression, not a division. */
/** `)` that closes the parenthesis of `if`, `while`, `for` or `with`: a `/` after it starts a regular expression. */
const KEYWORD_PAREN = ')kw';
const PAREN_KEYWORDS = new Set(['if', 'while', 'for', 'with']);
const regexAllowed = (prev: string): boolean => prev === '' || prev === KEYWORD_PAREN || /^[(,=:[!&|?{};+\-*%<>~^]$/.test(prev) || REGEX_AFTER_WORD.has(prev);

/**
 * String literals and comments of JavaScript source (a rough scan), each with its 1-based line. Regular expression literals are skipped (a quote in
 * `/"/` does not open a string), and string literals inside `${...}` of a template are found. Not handled: `"a" + "b"` is two short literals.
 * Throws `TOO_DEEP` when templates nest deeper than `MAX_NESTING`.
 */
const TOO_DEEP = new Error('templates nest too deeply');
function jsLiterals(code: string): { line: number; text: string }[] {
  const out: { line: number; text: string }[] = [];
  let line = 1;
  let i = 0;
  let depth = 0;
  const quoted = (q: string): void => {
    const start = line;
    let text = '';
    i++;
    while (i < code.length && code[i] !== q) {
      if (code[i] === '\\') {
        i++;
        if (code[i] === 'n' || code[i] === 'r' || code[i] === 't') text += ' ';
        else text += code[i] ?? '';
        i++;
        continue;
      }
      if (code[i] === '\n') line++;
      text += code[i] ?? '';
      i++;
    }
    i++;
    out.push({ line: start, text });
  };
  const template = (): void => {
    if (++depth > MAX_NESTING) throw TOO_DEEP;
    const start = line;
    let text = '';
    i++;
    while (i < code.length && code[i] !== '`') {
      if (code[i] === '\\') i++;
      else if (code[i] === '$' && code[i + 1] === '{') {
        i += 2;
        scan(true);
        text += ' ';
        continue;
      } else if (code[i] === '\n') line++;
      text += code[i] ?? '';
      i++;
    }
    i++;
    depth--;
    out.push({ line: start, text });
  };
  const regex = (): void => {
    let inClass = false;
    i++;
    while (i < code.length && code[i] !== '\n') {
      const c = code[i];
      if (c === '\\') i++;
      else if (c === '[') inClass = true;
      else if (c === ']') inClass = false;
      else if (c === '/' && !inClass) break;
      i++;
    }
    i++;
    while (i < code.length && /[a-z]/i.test(code[i]!)) i++;
  };
  /** Scans code; inside a template expression, returns after its closing brace. */
  function scan(inTemplate: boolean): void {
    let depth = 0;
    let prev = '';
    const parens: boolean[] = [];
    while (i < code.length) {
      const ch = code[i]!;
      if (ch === '\n') line++;
      if (/\s/.test(ch)) i++;
      else if (ch === '/' && code[i + 1] === '/') {
        const from = i + 2;
        while (i < code.length && code[i] !== '\n') i++;
        out.push({ line, text: code.slice(from, i) });
      } else if (ch === '/' && code[i + 1] === '*') {
        const start = line;
        i += 2;
        const from = i;
        while (i < code.length && !(code[i] === '*' && code[i + 1] === '/')) {
          if (code[i] === '\n') line++;
          i++;
        }
        out.push({ line: start, text: code.slice(from, i) });
        i += 2;
      } else if (ch === '"' || ch === "'") {
        quoted(ch);
        prev = '"';
      } else if (ch === '`') {
        template();
        prev = '`';
      } else if (ch === '/') {
        if (regexAllowed(prev)) {
          regex();
          prev = ')';
        } else {
          i++;
          prev = '/';
        }
      } else if (/[A-Za-z0-9_$]/.test(ch)) {
        const start = i;
        while (i < code.length && /[A-Za-z0-9_$]/.test(code[i]!)) i++;
        prev = code.slice(start, i);
      } else {
        if (inTemplate && ch === '{') depth++;
        else if (inTemplate && ch === '}') {
          if (depth === 0) return void i++;
          depth--;
        }
        if (ch === '(') parens.push(PAREN_KEYWORDS.has(prev));
        prev = ch === ')' && parens.pop() === true ? KEYWORD_PAREN : ch;
        i++;
      }
    }
  }
  scan(false);
  return out;
}

/** The leaf name says the field holds a digest. */
const isHashField = (leaf: string): boolean => HASH_FIELD_RE.test(norm(leaf));

/**
 * Finds secret-like values in the files of a package, and reports only where (file and field path), never the value; a mapping key that is itself
 * secret-like prints as `<key>`:
 * 1. a string in or under a credential field (see `Family`) that is not `${NAME}`, `{{path}}` or `{secret: NAME}`; in a header list `[{name, value}]` the name says whether the value is one;
 * 2. in any string, YAML key, rows.csv cell, and JavaScript string literal or comment: a token that is a url with a password or a credential query parameter, a `;`-separated connection string with a literal password or key,
 *    a hex string of 32 or more characters (unless under a hash, digest, checksum, etag, sha or commit field), a token with a known credential prefix (`sk_`, `rk_`, `AKIA`, `ghp_`, `xox`, a PEM header),
 *    or a token of 20 or more characters with at least 4.0 bits of entropy per character (3.3 for a mixed-case base64-like token under 32 characters), except URLs, JSONPath and plain identifiers;
 * 3. a rows.csv column named like a credential with any literal value.
 * A string longer than 64 KiB, or JavaScript that nests templates too deeply, is not scanned: it is reported as `secret_scan_input_too_large`.
 */
export function scanSecrets(files: PackageFiles): Issue[] {
  const issues: Issue[] = [];
  const flag = (path: string, why: string): void => void issues.push({ code: 'secret_literal', path, message: `a secret-like value (${why}): keep the name in \`{secret: NAME}\` or \`\${NAME}\` and set the value per environment`, severity: 'error' });
  const tooLarge = (path: string, why: string): void => void issues.push({ code: 'secret_scan_input_too_large', path, message: `${why}: it was not scanned for secrets; shorten it or keep it out of the package`, severity: 'error' });
  const tooLong = (path: string, n: number): void => tooLarge(path, `a string of ${n} characters is longer than ${MAX_SCAN_LENGTH}`);
  /** A pair `{name, value}` whose name marks a credential: the value is in a credential field. */
  const pairIsCredential = (v: Record<string, unknown>, family: Family | undefined): boolean => {
    if (!('value' in v)) return false;
    // the header name is `name`, `header`, or (next to a `value`) `key`
    const name = [v.name, v.header, v.key].find((x) => typeof x === 'string') as string | undefined;
    return name !== undefined && (family === 'headers' ? CREDENTIAL_NAME_RE.test(name) : isKeyLeaf(name));
  };

  const walk = (file: string, v: unknown, at: (string | number)[], family: Family | undefined, leaf: string): void => {
    const where = (): string => `${file}#${at.join('.')}`;
    if (at.length > 200) return tooLarge(where(), 'nested more than 200 levels deep');
    if (typeof v === 'string') {
      if (v.length > MAX_SCAN_LENGTH) return tooLong(where(), v.length);
      if (family !== undefined && literalCredential(family, leaf, v)) return flag(where(), `a literal in a credential field (${family})`);
      if (leaf === 'path' && urlCredential(v)) return flag(where(), 'a credential in a url or path');
      const why = textIssue(v, isHashField(leaf));
      if (why !== undefined) flag(where(), why);
    } else if (Array.isArray(v)) v.forEach((x, i) => walk(file, x, [...at, i], family, leaf));
    else if (v !== null && typeof v === 'object') {
      if (isSecretRef(v)) return;
      const pair = pairIsCredential(v as Record<string, unknown>, family);
      for (const [k, x] of Object.entries(v)) {
        let shown = k;
        if (k.length > MAX_SCAN_LENGTH) {
          shown = '<key>';
          tooLarge(`${file}#${[...at, shown].join('.')}`, `a mapping key of ${k.length} characters is longer than ${MAX_SCAN_LENGTH}`);
        } else {
          const why = textIssue(k, false);
          if (why !== undefined) {
            shown = '<key>';
            flag(`${file}#${[...at, shown].join('.')}`, `a mapping key: ${why}`);
          }
        }
        // in a header list the `name`, `header` or `key` next to a `value` is the header's name, not a credential
        const nameField = 'value' in v && (k === 'name' || k === 'header' || k === 'key') && typeof x === 'string';
        walk(file, x, [...at, shown], nameField ? undefined : (pair && k === 'value' ? 'auth' : undefined) ?? blobFamily(file, at, k) ?? familyOf(k) ?? family, k);
      }
    }
  };

  const scanCsv = (file: string, text: string): void => {
    const split = splitCsv(text.startsWith('﻿') ? text.slice(1) : text);
    if ('error' in split) return;
    const header = split.records[0] ?? [];
    split.records.forEach((rec, i) => {
      const path = `${file}#line ${i + 1}`;
      const big = rec.find((c) => c.length > MAX_SCAN_LENGTH);
      if (big !== undefined) return tooLong(path, big.length);
      for (let j = 0; j < rec.length; j++) {
        const cell = rec[j]!;
        const col = header[j] ?? '';
        if (i > 0 && cell !== '' && isCredentialLeaf(col) && !isOnlyPlaceholders(cell) && !/^\{\s*"secret"\s*:\s*"[A-Z][A-Z0-9_]{0,63}"\s*\}$/.test(cell)) return flag(path, `a literal in a credential column (${col.length} characters)`);
        const why = textIssue(cell, i > 0 && isHashField(col));
        if (why !== undefined) return flag(path, why);
      }
    });
  };

  for (const [file, text] of files) {
    if (file.endsWith('.yaml')) {
      let doc: unknown;
      try {
        const parsed = parseDocument(text);
        if (parsed.errors.length > 0) continue;
        // a number would lose its digits (`0x<hex>` becomes a float): scan its source text instead, as a string
        visit(parsed, { Scalar(_key, node) { if ((typeof node.value === 'number' || typeof node.value === 'bigint') && typeof node.source === 'string') node.value = node.source; } });
        doc = parsed.toJS();
      } catch {
        continue; // a yaml_syntax issue is reported by the parser
      }
      walk(file, doc, [], undefined, '');
    } else if (file.endsWith('.js')) {
      let literals: { line: number; text: string }[];
      try {
        literals = jsLiterals(text);
      } catch (e) {
        if (e !== TOO_DEEP) throw e;
        tooLarge(file, 'templates nest more than 64 levels deep');
        continue;
      }
      for (const lit of literals) {
        const path = `${file}#line ${lit.line}`;
        if (lit.text.length > MAX_SCAN_LENGTH) tooLong(path, lit.text.length);
        else {
          const why = textIssue(lit.text, false);
          if (why !== undefined) flag(path, why);
        }
      }
    } else if (file.endsWith('.csv')) scanCsv(file, text);
  }
  return issues;
}

/** The recognisers of credential fields, shared with placeholder resolution so both agree on what a credential field is. */
export { CREDENTIAL_NAME_RE, CREDENTIAL_VALUE_RE, familyOf, isKeyLeaf, isNameKey };
export type { Family };
