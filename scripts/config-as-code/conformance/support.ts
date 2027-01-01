import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { parse, stringify } from 'yaml';

// Helpers for the conformance package (config-as-code spec §10, plan Task 31): load the package as a path -> text map and apply a scripted patch to it.
// Patch files (`mutations/*.patch.yaml`, and the `patch:` of `breaking/*.yaml`) are lists of `edits`; every path is `a.b[key=x].c` (a `[key=x]` picks the list item whose `key` is x).

export const ROOT = import.meta.dirname;
export const PACKAGE_DIR = join(ROOT, 'package');

export type Files = Map<string, string>;
export interface Edit {
  /** `set`: put `value` at `path`; `insert`: add `value` to the list at `path`; `remove`: drop what `path` points at; `create_file`/`write_file`/`delete_file`/`move_file` work on whole files (`write_file` replaces an existing file's text); `journal` appends a rename entry */
  op: 'set' | 'insert' | 'remove' | 'create_file' | 'write_file' | 'delete_file' | 'move_file' | 'journal';
  file?: string;
  path?: string;
  value?: unknown;
  /** move_file */
  to?: string;
  /** journal */
  entry?: { kind: string; from: string; to: string };
}
/** One plan entry. `verdict` is what a plan over an empty target says (no data, no runs); `fields` lists the changed field paths where the entry folds into its owner (state, transition and operation changes show up on the workflow or connector). */
export interface Expected { op: 'add' | 'change' | 'remove' | 'rename'; kind: string; key: string; fromKey?: string; fields?: string[]; verdict: 'safe' | 'warns' | 'blocks' }
export interface Patch { name: string; kind: string; change: 'add' | 'change' | 'rename' | 'remove'; description: string; edits: Edit[]; expect: Expected[] }
export interface Breaking {
  name: string;
  code: string;
  description: string;
  /** what the target holds before the apply: fictional counts and rows, never real values */
  seed: Record<string, unknown>;
  patch: Edit[];
  expect: { verdict: 'blocks'; code: string; count?: number; hint?: string; unchanged: true };
}

export function readTree(dir: string): Files {
  const out: Files = new Map();
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.set(relative(dir, p).split(sep).join('/'), readFileSync(p, 'utf8'));
    }
  };
  walk(dir);
  return new Map([...out].sort(([a], [b]) => (a < b ? -1 : 1)));
}

export const loadConformance = (): Files => readTree(PACKAGE_DIR);
export const loadPatches = (): Patch[] =>
  [...readTree(join(ROOT, 'mutations'))].filter(([f]) => f.endsWith('.patch.yaml')).map(([, t]) => parse(t) as Patch);
export const loadBreaking = (): Breaking[] =>
  [...readTree(join(ROOT, 'breaking'))].filter(([f]) => f.endsWith('.yaml')).map(([, t]) => parse(t) as Breaking);

type Seg = { name: string; select?: [string, string] };
function segments(path: string): Seg[] {
  return path.split('.').map((s) => {
    const m = /^([^[\]]+)(?:\[([^=\]]+)=([^\]]+)\])?$/.exec(s);
    if (!m) throw new Error(`bad path segment ${JSON.stringify(s)} in ${path}`);
    return m[2] === undefined ? { name: m[1]! } : { name: m[1]!, select: [m[2], m[3]!] };
  });
}

type Obj = Record<string, any>;
/** the container holding the last segment, so a caller can set or delete it */
function resolve(doc: unknown, path: string): { parent: any; index: string | number } {
  const segs = segments(path);
  let cur: any = doc;
  for (const [i, s] of segs.entries()) {
    const last = i === segs.length - 1;
    if (s.select) {
      const list = cur[s.name] as Obj[];
      if (!Array.isArray(list)) throw new Error(`${s.name} is not a list in ${path}`);
      const at = list.findIndex((x) => String(x[s.select![0]]) === s.select![1]);
      if (at < 0) throw new Error(`no ${s.name} item with ${s.select[0]}=${s.select[1]} in ${path}`);
      if (last) return { parent: list, index: at };
      cur = list[at];
    } else if (last) return { parent: cur, index: s.name };
    else {
      if (cur[s.name] === undefined) throw new Error(`no ${s.name} in ${path}`);
      cur = cur[s.name];
    }
  }
  throw new Error(`empty path ${path}`);
}

const render = (v: unknown): string => stringify(v, { lineWidth: 0 });

/** A copy of `files` with every edit applied, in order. Throws when an edit points at something that does not exist. */
export function applyEdits(files: Files, edits: Edit[]): Files {
  const out: Files = new Map(files);
  for (const e of edits) {
    switch (e.op) {
      case 'create_file':
        if (out.has(e.file!)) throw new Error(`${e.file} already exists`);
        out.set(e.file!, typeof e.value === 'string' ? e.value : render(e.value));
        break;
      case 'write_file':
        if (!out.has(e.file!)) throw new Error(`${e.file} does not exist`);
        out.set(e.file!, typeof e.value === 'string' ? e.value : render(e.value));
        break;
      case 'delete_file':
        if (!out.delete(e.file!)) throw new Error(`${e.file} does not exist`);
        break;
      case 'move_file': {
        const text = out.get(e.file!);
        if (text === undefined) throw new Error(`${e.file} does not exist`);
        out.delete(e.file!);
        out.set(e.to!, text);
        break;
      }
      case 'journal': {
        const doc = parse(out.get('workspace/renames.yaml') ?? 'renames: []\n') as Obj;
        doc.renames = [...(doc.renames ?? []), e.entry];
        out.set('workspace/renames.yaml', render(doc));
        break;
      }
      default: {
        const text = out.get(e.file!);
        if (text === undefined) throw new Error(`${e.file} does not exist`);
        const doc = parse(text) as Obj;
        if (e.op === 'insert') {
          const { parent, index } = resolve(doc, e.path!);
          if (!Array.isArray(parent[index])) throw new Error(`${e.path} is not a list`);
          parent[index].push(e.value);
        } else {
          const { parent, index } = resolve(doc, e.path!);
          if (e.op === 'remove') {
            if (Array.isArray(parent)) parent.splice(index as number, 1);
            else delete parent[index];
          } else parent[index] = e.value;
        }
        out.set(e.file!, render(doc));
      }
    }
  }
  return out;
}
