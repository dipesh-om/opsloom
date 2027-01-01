/**
 * Renaming a run variable (a key of `run_variables_schema`, stored at `run.context.<key>`): the structural rewrite of the places
 * in a draft's JSON that read or write it. Pure; the rows and the version lock are `rename-key.ts`'s.
 *  - read: `{{run.context.<key>…}}` tokens (whole or inside text), `$.run.context.<key>…` paths, JSON-logic `{var: 'run.context.<key>…'}`
 *    (string or array form);
 *  - write/read by context path: an object that is exactly `{run: '<path>'}` (mapping target, rule input source, rule `asOf`; the only
 *    shape the platform gives `run`), the path relative to the context, with the optional `$.` and one `run.`/`context.` prefix the engine
 *    strips on writes. A variable that is itself called `run` or `context` is read as the key, not as a prefix.
 * `root` is `['payload']` for an emitter that sends the whole run context as its payload (`{{payload.<key>}}`, no `{run}` shapes there).
 * Segments are matched whole, so `amount` never touches `amount_due` or a nested `x.amount`. Not found: a key assembled at run time
 * (computed `var` paths, concatenated text) and a literal string that merely looks like a path.
 */
export function rewriteRunVariable(value: unknown, from: string, to: string, root: readonly string[] = ['run', 'context']): { value: unknown; count: number } {
  let count = 0;
  const byContext = root.length === 2;
  const readPath = (path: string): string => {
    const dollar = path.startsWith('$.') ? '$.' : '';
    const segs = path.slice(dollar.length).split('.');
    if (!root.every((r, i) => segs[i] === r) || segs[root.length] !== from) return path;
    count++;
    return dollar + [...root, to, ...segs.slice(root.length + 1)].join('.');
  };
  const relPath = (path: string): string => {
    const dollar = path.startsWith('$.') ? '$.' : '';
    const segs = path.slice(dollar.length).split('.');
    const prefixed = (segs[0] === 'run' || segs[0] === 'context') && segs[0] !== from && segs.length > 1;
    const at = prefixed ? 1 : 0;
    if (segs[at] !== from) return path;
    count++;
    const next = [...segs];
    next[at] = to;
    return dollar + next.join('.');
  };
  const text = (s: string): string => {
    if (s.startsWith('$.')) {
      const p = readPath(s);
      if (p !== s) return p;
    }
    return s.replace(/\{\{(\s*)([A-Za-z0-9_.$]+)(\s*)\}\}/g, (_m, a: string, p: string, b: string) => `{{${a}${readPath(p)}${b}}}`);
  };
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return text(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v === null || typeof v !== 'object') return v;
    const o = v as Record<string, unknown>;
    const keys = Object.keys(o);
    if (byContext && keys.length === 1 && keys[0] === 'run' && typeof o.run === 'string') return { run: relPath(o.run) };
    if (keys.length === 1 && keys[0] === 'var') {
      const p = o.var;
      if (typeof p === 'string') return { var: readPath(p) };
      if (Array.isArray(p) && typeof p[0] === 'string') return { var: [readPath(p[0]), ...p.slice(1).map(walk)] };
    }
    return Object.fromEntries(keys.map((k) => [k, walk(o[k])]));
  };
  const out = walk(value);
  return { value: out, count };
}
