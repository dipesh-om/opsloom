import type { PackageModel } from './model.ts';

/**
 * A `${NAME}` found in a credential field. It is not resolved (a secret is a `{ secret: NAME }` reference) and stays in the model as written.
 * `wb lint` does NOT reject it today (a bare placeholder passes the secrets scan), and nothing consumes `blocked` yet: a non-empty `blocked`
 * must fail the plan in Task 16, so the literal `${NAME}` is never sent upstream.
 *
 * Be aware of how wide the families are: the `headers` family blocks EVERY `${NAME}` in a header (`X-Region: ${REGION}` too), and so does every
 * leaf of an inflow connection's `config` other than a name-like one.
 */
export interface BlockedPlaceholder {
  name: string;
  path: string;
}

export interface PlaceholderResult {
  model: PackageModel;
  /** Names with no value in `values`, sorted, once each. They stay as written in the model. */
  unresolved: string[];
  /** `${NAME}` found in a credential field (the secrets scan's families: auth and credential-named leaves, headers, a connector's authConfig, an inflow connection's config, an operation's credential query/body leaves) or in a credential slot of a URL, left as written. */
  blocked: BlockedPlaceholder[];
}

import { credentialSlots, CREDENTIAL_NAME_RE, CREDENTIAL_VALUE_RE, familyOf, isKeyLeaf, isNameKey, type Family } from './secrets-scan.ts';

const NAME_START = /[A-Z]/;
const NAME_REST = /[A-Z0-9_]/;
const MAX_NAME = 64;

/**
 * Finds the `${NAME}` placeholders of one string in a single left-to-right scan (each position is looked at a bounded number of times, so
 * the cost is linear in the length). Only an exact `${` + UPPER_SNAKE name (1 to 64) + `}` is a placeholder; anything else stays text
 * (`wb lint` reports a malformed one).
 */
function scan(s: string, on: (name: string, at: number) => string | undefined): string {
  let out = '';
  let from = 0;
  let i = s.indexOf('${');
  while (i !== -1) {
    let j = i + 2;
    if (j < s.length && NAME_START.test(s[j]!)) {
      j++;
      while (j < s.length && j - (i + 2) < MAX_NAME && NAME_REST.test(s[j]!)) j++;
      if (s[j] === '}') {
        const rep = on(s.slice(i + 2, j), i);
        if (rep !== undefined) {
          out += s.slice(from, i) + rep;
          from = j + 1;
        }
        i = s.indexOf('${', j + 1);
        continue;
      }
    }
    i = s.indexOf('${', i + 2);
  }
  return from === 0 ? s : out + s.slice(from);
}

const MAX_DEPTH = 200;
const isSecretRef = (v: object): boolean => Object.keys(v).length === 1 && typeof (v as Record<string, unknown>).secret === 'string';

/** Families that depend on where a field sits in the model (the file-path rules of the secrets scan, `blobFamily`). */
function blobFamilyAt(path: string[]): Family | undefined {
  const [kind, , part, field] = path;
  if (kind === 'connectors' && part === 'connector' && path.length === 4 && field === 'authConfig') return 'auth';
  if (kind === 'inflows' && part === 'connection' && path.length === 4 && field === 'config') return 'auth';
  if (kind === 'connectors' && part === 'operations' && path.length === 5 && (path[4] === 'query' || path[4] === 'body')) return 'fields';
  return undefined;
}

/** Does the family make every placeholder in this string a credential (the secrets scan's `literalCredential`, with placeholders counting too)? */
function wholeStringBlocked(family: Family | undefined, leaf: string, s: string): boolean {
  if (family === 'auth') return !isNameKey(leaf);
  if (family === 'headers') return true;
  if (family === 'fields') return isKeyLeaf(leaf) || CREDENTIAL_VALUE_RE.test(s);
  return false;
}

/**
 * Replaces `${NAME}` in the string values of the package with the non-secret, per-environment `values` (`environments/<env>.yaml`
 * `values:`, as `resolveEnv(dir, env).values`). One pass: an inserted value is not expanded again. Object keys are not touched, and neither
 * are function source, a code rule's body or the environment files (`${...}` there is not a placeholder, and nothing there is reported). A name
 * with no value is reported in `unresolved` and left in place, never guessed. A name in a credential field (the same families `wb lint` uses:
 * `familyOf`, a connector's authConfig, an inflow connection's config, an operation's credential query and body leaves, header lists) or in a
 * credential slot of a URL (user part, a `token=` style parameter) is reported in `blocked` and left in place. Secrets are not placeholders:
 * they stay `{ secret: NAME }` references and are resolved on the server. The input is not changed. A model nested deeper than 200 levels is refused.
 */
export function resolvePlaceholders(m: PackageModel, values: Record<string, string>): PlaceholderResult {
  const unresolved = new Set<string>();
  const blocked: BlockedPlaceholder[] = [];
  const lookup = (name: string): string | undefined => (Object.hasOwn(values, name) && typeof values[name] === 'string' ? values[name] : undefined);
  const put = (o: object, k: string, v: unknown): void => void Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });

  const untouched = (path: string[]): boolean => {
    const [kind, key, part, field] = path;
    if (kind === 'environments') return true;
    if (kind === 'functions' && part === 'code' && path.length === 3) return true;
    if (kind === 'rules' && part === 'rule' && field === 'body' && path.length === 4) return m.rules[key!]?.rule.kind === 'code';
    return false;
  };

  const walk = (v: unknown, path: string[], family: Family | undefined, leaf: string): unknown => {
    if (path.length > MAX_DEPTH) throw new Error('the model is nested too deeply to resolve');
    if (untouched(path)) return structuredClone(v);
    if (typeof v === 'string') {
      const whole = wholeStringBlocked(family, leaf, v);
      const slots = v.includes('${') ? credentialSlots(v) : [];
      let si = 0; // placeholders come in ascending order, and the slots are sorted and disjoint
      return scan(v, (name, at) => {
        while (si < slots.length && slots[si]![1] <= at) si++;
        if (whole || (si < slots.length && at >= slots[si]![0])) {
          blocked.push({ name, path: path.join('.') });
          return undefined;
        }
        const r = lookup(name);
        if (r === undefined) unresolved.add(name);
        return r;
      });
    }
    if (Array.isArray(v)) return v.map((x, i) => walk(x, [...path, String(i)], family, leaf));
    if (v !== null && typeof v === 'object') {
      const o: Record<string, unknown> = {};
      const secretRef = isSecretRef(v);
      const rec = v as Record<string, unknown>;
      // a header list entry `{ name, value }`: the name says whether the value is a credential
      const pairName = 'value' in rec ? [rec.name, rec.header, rec.key].find((x) => typeof x === 'string') : undefined;
      const pairCredential = typeof pairName === 'string' && (family === 'headers' ? CREDENTIAL_NAME_RE.test(pairName) : isKeyLeaf(pairName));
      for (const [k, x] of Object.entries(v)) {
        const nameField = 'value' in rec && (k === 'name' || k === 'header' || k === 'key') && typeof x === 'string';
        const childPath = [...path, k];
        const childFamily = nameField ? undefined : (pairCredential && k === 'value' ? 'auth' : undefined) ?? blobFamilyAt(childPath) ?? familyOf(k) ?? family;
        put(o, k, secretRef ? structuredClone(x) : walk(x, childPath, childFamily, k));
      }
      return o;
    }
    return v;
  };

  const model: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(m)) put(model, k, walk(x, [k], undefined, k));
  return { model: model as unknown as PackageModel, unresolved: [...unresolved].sort(), blocked };
}
