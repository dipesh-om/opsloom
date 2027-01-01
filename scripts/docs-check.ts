#!/usr/bin/env node
// Checks that the docs match the code: required sections in every feature doc (docs/reference/features/<tag>.md), repo paths that exist, `/v1` paths
// against the service's OpenAPI document (both directions, minus `@Internal()` routes), error codes and permission
// keys from `@wb/types`, no secrets, no v2-only terms on the architecture pages, relative links that resolve.
//
//   node scripts/docs-check.ts [--openapi <file>] [--only tag,tag] [--html <file>]
//
// Prints one line per problem (`<file>: <kind>: <detail>`, file relative to the repo root) and a summary line;
// exits 1 when there is any problem, 2 on bad usage.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ERROR_CODES, PERMISSION_KEYS, PLATFORM_PERMISSION_KEYS } from '@wb/types';

// 02-interfaces.md §9.
export const FEATURE_TAGS: readonly string[] = [
  'data-model', 'tables', 'rows', 'query', 'workflows', 'engine', 'functions', 'types', 'inflow', 'forms',
  'integrations', 'collab', 'tenancy', 'access', 'platform', 'ops-ui', 'builder-ui', 'security', 'testing', 'reports', 'rules', 'platform-admin',
];

export const REQUIRED_SECTIONS: readonly string[] = [
  'Purpose', 'Behaviour', 'Data model', 'API', 'Modules and components', 'Limits', 'Errors', 'Extension points',
];

const STALE_TERMS = ['callRpc', 'parseRpcError', 'apply_transition', 'private.validate_form', 'run-files', 'record = run'];
const PATH_PREFIX = /^(apps|packages|supabase|scripts|docs)\//;
const CODE_TOKEN = /^[a-z][a-z0-9_]*$/;
const PERMISSION_TOKEN = /^(manage|view|invite|design|publish|monitor|export)_[a-z0-9_]+$/;
const SECRET_PATTERNS = [
  /sb_secret_[A-Za-z0-9_-]{8,}/g,
  /eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
];
const KNOWN_CODES = new Set(Object.keys(ERROR_CODES));
// workspace permissions plus the platform console's (`manage_platform_jobs`, ...; packages/types/src/platform.ts)
const KNOWN_PERMISSIONS = new Set<string>([...PERMISSION_KEYS, ...PLATFORM_PERMISSION_KEYS]);

// Blank out fenced code blocks (``` or ~~~), keeping line numbers.
function stripFences(md: string): string {
  let fence: string | null = null;
  return md
    .split('\n')
    .map((line) => {
      const m = line.match(/^\s*(`{3,}|~{3,})/);
      if (m && (fence === null || m[1].startsWith(fence))) {
        fence = fence === null ? m[1] : null;
        return '';
      }
      return fence === null ? line : '';
    })
    .join('\n');
}

// HTML `<code>x</code>` → markdown `` `x` ``, so the design page goes through the same token rules.
function htmlCodeToTicks(text: string): string {
  return text.replace(/<code>([^<`]*)<\/code>/g, '`$1`');
}

function inlineSpans(text: string): string[] {
  return [...text.matchAll(/`([^`\n]+)`/g)].map((m) => m[1].trim());
}

function uniq<T>(items: Iterable<T>): T[] {
  return [...new Set(items)];
}

function level2Headings(md: string): string[] {
  return [...stripFences(md).matchAll(/^##\s+(.+?)\s*#*\s*$/gm)].map((m) => m[1]);
}

export function missingSections(md: string): string[] {
  const have = new Set(level2Headings(md));
  return REQUIRED_SECTIONS.filter((s) => !have.has(s));
}

// `a/{b,c}/d` → `a/b/d`, `a/c/d` (nested groups expand one at a time).
function expandBraces(p: string): string[] {
  const m = p.match(/\{([^{}]*)\}/);
  if (!m || m.index === undefined) return [p];
  const head = p.slice(0, m.index);
  const tail = p.slice(m.index + m[0].length);
  return m[1].split(',').flatMap((alt) => expandBraces(head + alt + tail));
}

export function pathRefs(md: string): string[] {
  const refs: string[] = [];
  for (const span of inlineSpans(htmlCodeToTicks(stripFences(md)))) {
    // A command or `file › test name` span names its path first: `scripts/db.mjs migrate` → `scripts/db.mjs`.
    const token = span.split(/\s/)[0].replace(/#.*$/, '').replace(/[.,;:)]+$/, '');
    if (!PATH_PREFIX.test(token)) continue;
    for (const expanded of expandBraces(token.replace(/:\d+(-\d+)?$/, ''))) {
      const segments = expanded.split('/');
      // Globs and `<placeholder>` segments: keep the literal directory before them.
      const glob = segments.findIndex((s) => /[*?…<>]|\.\.\./.test(s));
      const literal = glob === -1 ? segments : segments.slice(0, glob);
      const ref = literal.join('/').replace(/\/+$/, '');
      if (ref) refs.push(ref);
    }
  }
  return uniq(refs);
}

export function missingPaths(refs: string[], exists: (p: string) => boolean): string[] {
  return uniq(refs).filter((p) => !exists(p));
}

export function normalizePath(p: string): string {
  const out = p
    .split('/')
    .map((s) => (/^(:\w+|\{[^}]*\}|<[^>]*>|&lt;.*&gt;|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.test(s) ? '{}' : s))
    .join('/');
  return out.length > 1 ? out.replace(/\/+$/, '') : out;
}

// `/v1` (or the unversioned `/health`) not preceded by a letter or path character, so `/auth/v1/...` does not count but `:3003/v1/...` does.
const V1_PATH =
  /(?<![A-Za-z_\-/])\/(?:v1|health)(?:\/(?:[A-Za-z0-9_.~-]+|:[A-Za-z_]\w*|\{(?:[A-Za-z_]\w*)?\}|<[A-Za-z_][\w-]*>|&lt;[A-Za-z_][\w-]*&gt;))*\/?/g;

export function docPaths(text: string): Set<string> {
  const paths = new Set<string>();
  for (const m of text.matchAll(V1_PATH)) {
    const p = normalizePath(m[0].replace(/\.+$/, '').replace(/\/+$/, ''));
    if (p !== '/v1') paths.add(p);
  }
  return paths;
}

const NON_OPENAPI_PREFIXES: readonly string[] = ['/v1/auth', '/v1/realtime'];

export function openapiPaths(doc: { paths: Record<string, unknown> }): Set<string> {
  return new Set(Object.keys(doc.paths ?? {}).map(normalizePath));
}

// Tokens after `PT\d{3}` (same span, the next backticked span, or a bare snake_case word), plus every code-shaped backticked token inside
// the `## Errors` section, that are not in ERROR_CODES. First-occurrence order, deduped.
export function unknownCodes(text: string): string[] {
  const found: string[] = [];
  let inErrors = false;
  const unfenced = stripFences(htmlCodeToTicks(text)).split('\n');
  htmlCodeToTicks(text)
    .split('\n')
    .forEach((line, i) => {
      const heading = unfenced[i].match(/^##\s+(.+?)\s*#*\s*$/);
      if (heading) inErrors = heading[1] === 'Errors';
      const hits: [number, string][] = [];
      // A bare word after `PT403 ` must look like a code (contain `_`), so prose such as "PT403 with …" passes.
      for (const m of line.matchAll(/PT\d{3}(\s+`?|`\s*`)([a-z][a-z0-9_]*)/g)) {
        if (m[1].includes('`') || m[2].includes('_')) hits.push([m.index, m[2]]);
      }
      if (inErrors) {
        for (const m of unfenced[i].matchAll(/`([^`\n]+)`/g)) {
          if (CODE_TOKEN.test(m[1].trim())) hits.push([m.index, m[1].trim()]);
        }
      }
      hits.sort((a, b) => a[0] - b[0]);
      for (const [, code] of hits) found.push(code);
    });
  return uniq(found).filter((c) => !KNOWN_CODES.has(c));
}

export function unknownPermissions(text: string): string[] {
  const tokens = inlineSpans(stripFences(htmlCodeToTicks(text))).filter((t) => PERMISSION_TOKEN.test(t));
  return uniq(tokens).filter((t) => !KNOWN_PERMISSIONS.has(t));
}

export function secretLike(text: string): string[] {
  return SECRET_PATTERNS.flatMap((re) => [...text.matchAll(re)].map((m) => m[0]));
}

export function staleTerms(text: string): string[] {
  const found: string[] = [];
  for (const line of text.split('\n')) {
    if (/\bv2\b/i.test(line)) continue;
    const hits = STALE_TERMS.map((t) => [line.indexOf(t), t] as const).filter(([i]) => i >= 0);
    for (const [, t] of hits.sort((a, b) => a[0] - b[0])) found.push(t);
  }
  return uniq(found);
}

// Remove comments so decorators named in JSDoc don't count. `//` only at line start or after whitespace (URLs stay).
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1');
}

type Decorator = { name: string; arg: string };

// Groups of consecutive decorators (`@A() @B('x')\n  method()`), each with its argument text.
function decoratorGroups(src: string): Decorator[][] {
  const groups: Decorator[][] = [];
  let current: Decorator[] = [];
  const re = /@(\w+)\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    let depth = 1;
    let i = re.lastIndex;
    while (i < src.length && depth > 0) {
      if (src[i] === '(') depth++;
      else if (src[i] === ')') depth--;
      i++;
    }
    current.push({ name: m[1], arg: src.slice(re.lastIndex, i - 1) });
    re.lastIndex = i;
    if (src.slice(i).trimStart()[0] !== '@') {
      groups.push(current);
      current = [];
    }
  }
  if (current.length) groups.push(current);
  return groups;
}

const HTTP_DECORATORS = new Set(['Get', 'Post', 'Put', 'Patch', 'Delete', 'All', 'Head', 'Options']);

function literalArg(arg: string): string {
  return arg.match(/^\s*['"`]([^'"`]*)['"`]/)?.[1] ?? '';
}

// Paths of routes marked `@Internal()` (on the method, or on the controller class), statically from Nest source.
// Nest has no global prefix here: controllers declare `@Controller('v1/...')`, so prefix + path is the full path.
export function internalPaths(sources: { file: string; text: string }[]): Set<string> {
  const paths = new Set<string>();
  for (const { text } of sources) {
    let prefix = '';
    let classInternal = false;
    for (const group of decoratorGroups(stripComments(text))) {
      const names = group.map((d) => d.name);
      const controller = group.find((d) => d.name === 'Controller');
      if (controller) {
        prefix = literalArg(controller.arg);
        classInternal = names.includes('Internal');
        continue;
      }
      const route = group.find((d) => HTTP_DECORATORS.has(d.name));
      if (route && (classInternal || names.includes('Internal'))) {
        const joined = [prefix, literalArg(route.arg)].join('/').split('/').filter(Boolean).join('/');
        paths.add(normalizePath(`/${joined}`));
      }
    }
  }
  return paths;
}

// Relative markdown links that don't resolve (http(s), mailto and other schemes, and #anchors are skipped).
function brokenLinks(md: string, file: string, root: string, exists: (p: string) => boolean): string[] {
  const broken: string[] = [];
  for (const m of stripFences(md).matchAll(/!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
    const target = m[1];
    if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('#')) continue;
    const bare = decodeURI(target.replace(/[#?].*$/, ''));
    if (!bare) continue;
    const abs = bare.startsWith('/') ? path.join(root, bare) : path.resolve(root, path.dirname(file), bare);
    const rel = path.relative(root, abs).split(path.sep).join('/');
    const ok = rel.startsWith('..') ? fs.existsSync(abs) : exists(rel === '' ? '.' : rel);
    if (!ok) broken.push(target);
  }
  return uniq(broken);
}

function redact(secret: string): string {
  if (secret.startsWith('-----')) return 'PEM private key header';
  return `${secret.slice(0, secret.startsWith('sb_secret_') ? 10 : 3)}…`;
}

// Files and directories known to git (tracked plus untracked-not-ignored, and ignored paths); plain fs without git.
function defaultExists(root: string): (p: string) => boolean {
  let listed: string;
  try {
    listed = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return (p) => fs.existsSync(path.join(root, p));
  }
  const known = new Set<string>(['.']);
  for (const file of listed.split('\0').filter(Boolean)) {
    const parts = file.split('/');
    for (let i = 1; i <= parts.length; i++) known.add(parts.slice(0, i).join('/'));
  }
  // Gitignored local files the docs describe (`apps/server/.env`) count as existing.
  const ignored = (p: string) => {
    try {
      execFileSync('git', ['check-ignore', '-q', '--no-index', '--', p], { cwd: root, stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  };
  return (p) => known.has(p.replace(/\/+$/, '')) || ignored(p);
}

function listFiles(root: string, dir: string, keep: (rel: string) => boolean): string[] {
  const abs = path.join(root, dir);
  if (!fs.existsSync(abs)) return [];
  return (fs.readdirSync(abs, { recursive: true }) as string[])
    .map((f) => path.join(dir, f).split(path.sep).join('/'))
    .filter((rel) => keep(rel) && fs.statSync(path.join(root, rel)).isFile())
    .sort();
}

type Problem = { file: string; kind: string; detail: string };
type Io = { root: string; log: (s: string) => void; exists?: (p: string) => boolean };

const USAGE =
  'usage: node scripts/docs-check.ts [--openapi <file>] [--only tag,tag] [--html <file>]  (feature docs: docs/reference/features/<tag>.md)';

export function run(argv: string[], io: Io): number {
  const opts: { openapi?: string; only?: string[]; html?: string } = {};
  for (let i = 0; i < argv.length; i++) {
    const value = argv[i + 1];
    if (!['--openapi', '--only', '--html'].includes(argv[i]) || value === undefined) {
      io.log(USAGE);
      return 2;
    }
    if (argv[i] === '--only') opts.only = value.split(',').map((t) => t.trim()).filter(Boolean);
    else if (argv[i] === '--openapi') opts.openapi = value;
    else opts.html = value;
    i++;
  }

  const { root, log } = io;
  const exists = io.exists ?? defaultExists(root);
  const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');
  const problems: Problem[] = [];
  const add = (file: string, kind: string, details: Iterable<string>) => {
    for (const detail of details) problems.push({ file, kind, detail });
  };

  // OpenAPI document and the `@Internal()` routes it leaves out.
  let api: Set<string> | null = null;
  if (opts.openapi === undefined) {
    log('docs-check: no --openapi given; skipping OpenAPI checks');
  } else if (!fs.existsSync(path.resolve(root, opts.openapi))) {
    add(opts.openapi, 'openapi', ['file not found']);
  } else {
    try {
      const doc = JSON.parse(fs.readFileSync(path.resolve(root, opts.openapi), 'utf8'));
      if (doc && typeof doc.paths === 'object' && doc.paths !== null) api = openapiPaths(doc);
      else add(opts.openapi, 'openapi', ['no paths object']);
    } catch {
      add(opts.openapi, 'openapi', ['invalid JSON']);
    }
  }
  const controllers = listFiles(root, 'apps/server/src', (f) => f.endsWith('.ts') && !f.endsWith('.spec.ts'));
  const internal = internalPaths(controllers.map((file) => ({ file, text: read(file) })));

  const served = api;
  // Served by something other than a Nest controller, so absent from the OpenAPI document: Better Auth (`/v1/auth/*`) and the socket.io gateway.
  const unlisted = (p: string) => NON_OPENAPI_PREFIXES.some((x) => p === x || p.startsWith(`${x}/`));
  const v1Problems = (text: string) =>
    served ? [...docPaths(text)].filter((p) => !served.has(p) && !internal.has(p) && !unlisted(p)) : [];
  const secrets = (text: string) =>
    secretLike(text).map((s) => `${redact(s)} at line ${text.slice(0, text.indexOf(s)).split('\n').length}`);

  // Feature docs: every rule.
  const featureFile = (tag: string) => `docs/reference/features/${tag}.md`;
  for (const tag of opts.only ?? FEATURE_TAGS) {
    const file = featureFile(tag);
    if (!FEATURE_TAGS.includes(tag)) {
      add(file, 'unknown-tag', [`${tag} is not a feature tag`]);
      continue;
    }
    if (!fs.existsSync(path.join(root, file))) {
      add(file, 'missing-doc', [`no feature doc for tag ${tag}`]);
      continue;
    }
    const md = read(file);
    add(file, 'missing-section', missingSections(md));
    add(file, 'missing-path', missingPaths(pathRefs(md), exists));
    add(file, 'broken-link', brokenLinks(md, file, root, exists));
    add(file, 'unknown-path', v1Problems(md));
    add(file, 'unknown-code', unknownCodes(md));
    add(file, 'unknown-permission', unknownPermissions(md));
    add(file, 'secret', secrets(md));
  }

  // Architecture pages (docs/architecture/**/*.md minus the generated atlas) and the README (not with --only, which selects feature docs): paths, links, secrets, stale terms.
  const pages = opts.only ? [] : listFiles(root, 'docs/architecture', (f) => f.endsWith('.md') && !f.startsWith('docs/architecture/atlas/'));
  if (!opts.only && fs.existsSync(path.join(root, 'README.md'))) pages.push('README.md');
  for (const file of pages) {
    const md = read(file);
    add(file, 'missing-path', missingPaths(pathRefs(md), exists));
    add(file, 'broken-link', brokenLinks(md, file, root, exists));
    add(file, 'secret', secrets(md));
    add(file, 'stale-term', staleTerms(md));
  }

  // The design page (only with --html): /v1 paths, codes, permissions, secrets.
  if (opts.html !== undefined) {
    if (!fs.existsSync(path.resolve(root, opts.html))) add(opts.html, 'html', ['file not found']);
    else {
      const html = fs.readFileSync(path.resolve(root, opts.html), 'utf8');
      add(opts.html, 'unknown-path', v1Problems(html));
      add(opts.html, 'unknown-code', unknownCodes(html));
      add(opts.html, 'unknown-permission', unknownPermissions(html));
      add(opts.html, 'secret', secrets(html));
    }
  }

  // Coverage: every served (non-internal) path is mentioned by some feature doc, over all feature docs.
  if (served && opts.openapi !== undefined) {
    const documented = new Set<string>();
    for (const tag of FEATURE_TAGS) {
      const file = featureFile(tag);
      if (fs.existsSync(path.join(root, file))) for (const p of docPaths(read(file))) documented.add(p);
    }
    add(opts.openapi, 'undocumented-path', [...served].filter((p) => !internal.has(p) && !documented.has(p)));
  }

  for (const p of problems) log(`${p.file}: ${p.kind}: ${p.detail}`);
  if (problems.length === 0) {
    log('docs-check: ok');
    return 0;
  }
  const counts = new Map<string, number>();
  for (const p of problems) counts.set(p.kind, (counts.get(p.kind) ?? 0) + 1);
  const summary = [...counts].sort(([a], [b]) => a.localeCompare(b)).map(([k, n]) => `${k} ${n}`);
  log(`docs-check: ${problems.length} problem(s) — ${summary.join(', ')}`);
  return 1;
}

function isMain(): boolean {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  process.exitCode = run(process.argv.slice(2), { root, log: (s) => console.log(s) });
}
