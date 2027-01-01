import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { DYNAMIC } from './model.ts';
import type {
  AnalyseOptions,
  GlobalGuardSite,
  AsyncEntry,
  CallEntry,
  ModuleEntry,
  RouteEntry,
  ServiceEntry,
  TableAccessEntry,
  TraceModel,
} from './model.ts';

export type { TraceModel } from './model.ts';

const HTTP_DECORATORS: Record<string, string> = {
  Get: 'GET',
  Post: 'POST',
  Put: 'PUT',
  Patch: 'PATCH',
  Delete: 'DELETE',
  Options: 'OPTIONS',
  Head: 'HEAD',
  All: 'ALL',
};
const TABLE_CALLS: Record<string, 'read' | 'write'> = {
  selectFrom: 'read',
  insertInto: 'write',
  updateTable: 'write',
  deleteFrom: 'write',
};
/** Decorators that gate a route. `UseGuards` lists guard classes; the others are rendered as `@Name(arg)`. */
const GATE_DECORATORS = ['TenantWorkspace', 'RequirePermission', 'RequireAnyPermission', 'PlatformRoute', 'Public', 'UseGuards'];
const GLOBAL_GUARD_TOKEN = 'APP_GUARD';
const OUTBOX_TYPE = /(Jobs|Queue|Outbox)/;

interface ClassInfo {
  name: string;
  node: ts.ClassDeclaration;
  sf: ts.SourceFile;
  file: string;
  /** constructor property name -> injected type name */
  props: Map<string, string>;
}

function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

function findBase(root: string): string {
  let dir = path.resolve(root);
  for (;;) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    const up = path.dirname(dir);
    if (up === dir) return path.resolve(root);
    dir = up;
  }
}

function listFiles(root: string, tsconfig: string): string[] {
  const abs = path.resolve(root);
  let names: string[] = [];
  const cfg = ts.readConfigFile(tsconfig, ts.sys.readFile);
  if (!cfg.error) {
    names = ts.parseJsonConfigFileContent(cfg.config, ts.sys, path.dirname(path.resolve(tsconfig))).fileNames;
  }
  if (names.length === 0) names = ts.sys.readDirectory(abs, ['.ts']);
  return names
    .map((f) => path.resolve(f))
    .filter((f) => f.startsWith(abs + path.sep) && !/\.(spec|test|d)\.ts$/.test(f) && f.endsWith('.ts'))
    .sort();
}

function decoratorsOf(node: ts.Node): ts.Decorator[] {
  return ts.canHaveDecorators(node) ? [...(ts.getDecorators(node) ?? [])] : [];
}

function decoratorCall(d: ts.Decorator): { name: string; args: readonly ts.Expression[] } | null {
  const e = d.expression;
  if (ts.isCallExpression(e) && ts.isIdentifier(e.expression)) return { name: e.expression.text, args: e.arguments };
  if (ts.isIdentifier(e)) return { name: e.text, args: [] };
  return null;
}

function stringOf(e: ts.Expression | undefined): string | null {
  if (e && (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e))) return e.text;
  return null;
}

/** `Foo`, `Foo.forRoot()`, `forwardRef(() => Foo)` -> `Foo`; anything else -> its source text. */
function refName(e: ts.Expression, sf: ts.SourceFile): string {
  if (ts.isIdentifier(e)) return e.text;
  if (ts.isCallExpression(e)) {
    const c = e.expression;
    if (ts.isPropertyAccessExpression(c) && ts.isIdentifier(c.expression)) return c.expression.text;
    if (ts.isIdentifier(c) && c.text === 'forwardRef') {
      const a = e.arguments[0];
      if (a && ts.isArrowFunction(a) && ts.isIdentifier(a.body)) return a.body.text;
    }
    return refName(c, sf);
  }
  return e.getText(sf);
}

function arrayProp(obj: ts.ObjectLiteralExpression, key: string, sf: ts.SourceFile): string[] {
  for (const p of obj.properties) {
    if (ts.isPropertyAssignment(p) && p.name.getText(sf) === key && ts.isArrayLiteralExpression(p.initializer)) {
      return p.initializer.elements.filter((x) => !ts.isSpreadElement(x)).map((x) => refName(x, sf));
    }
  }
  return [];
}

function joinPath(...parts: string[]): string {
  const segs = parts.flatMap((p) => p.split('/')).filter(Boolean);
  return '/' + segs.join('/');
}

function lineOf(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function typeName(t: ts.TypeNode | undefined, sf: ts.SourceFile): string | null {
  if (!t) return null;
  if (ts.isTypeReferenceNode(t)) return t.typeName.getText(sf);
  return t.getText(sf);
}

function ctorProps(node: ts.ClassDeclaration, sf: ts.SourceFile): Map<string, string> {
  const props = new Map<string, string>();
  for (const m of node.members) {
    if (!ts.isConstructorDeclaration(m)) continue;
    for (const p of m.parameters) {
      if (!ts.isIdentifier(p.name)) continue;
      const isProp = (ts.getModifiers(p) ?? []).some((x) =>
        [ts.SyntaxKind.PrivateKeyword, ts.SyntaxKind.ProtectedKeyword, ts.SyntaxKind.PublicKeyword, ts.SyntaxKind.ReadonlyKeyword].includes(x.kind),
      );
      if (!isProp) continue;
      let t = typeName(p.type, sf);
      const inj = decoratorsOf(p).map(decoratorCall).find((d) => d?.name === 'Inject');
      if (inj && inj.args[0] && (!t || t === 'unknown')) t = refName(inj.args[0], sf);
      props.set(p.name.text, t ?? 'unknown');
    }
  }
  return props;
}

/** A decorator argument as plain text: a literal or an identifier path; anything else (objects, calls) is elided. */
function gateArg(e: ts.Expression, sf: ts.SourceFile): string {
  const lit = stringOf(e);
  if (lit !== null) return lit;
  if (ts.isNumericLiteral(e) || e.kind === ts.SyntaxKind.TrueKeyword || e.kind === ts.SyntaxKind.FalseKeyword) return e.getText(sf);
  if (ts.isIdentifier(e)) return e.text;
  if (ts.isPropertyAccessExpression(e)) {
    const parts: string[] = [];
    let cur: ts.Expression = e;
    while (ts.isPropertyAccessExpression(cur)) {
      parts.unshift(cur.name.text);
      cur = cur.expression;
    }
    if (ts.isIdentifier(cur)) return [cur.text, ...parts].join('.');
  }
  return '...';
}

function guardsOf(node: ts.Node, sf: ts.SourceFile): string[] {
  const out: string[] = [];
  for (const d of decoratorsOf(node)) {
    const c = decoratorCall(d);
    if (!c || !GATE_DECORATORS.includes(c.name)) continue;
    if (c.name === 'UseGuards') for (const a of c.args) out.push(refName(a, sf));
    else out.push(`@${c.name}(${c.args.map((a) => gateArg(a, sf)).join(', ')})`);
  }
  return out;
}

/** Receiver `this.<prop>` -> prop name. */
function thisProp(e: ts.Expression): string | null {
  if (ts.isPropertyAccessExpression(e) && e.expression.kind === ts.SyntaxKind.ThisKeyword) return e.name.text;
  return null;
}

/** Text of a table-name argument, or the dynamic marker. */
function tableArg(arg: ts.Expression | undefined): string {
  const s = stringOf(arg);
  if (s === null) return DYNAMIC;
  return s.replace(/\s+as\s+\w+$/i, '').trim() || DYNAMIC;
}

/** Walk up a call chain (`a.withSchema('s').selectFrom('t')`) looking for a withSchema literal. */
function schemaOf(recv: ts.Expression): string | null {
  let cur: ts.Expression = recv;
  for (;;) {
    if (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression)) {
      if (cur.expression.name.text === 'withSchema') return stringOf(cur.arguments[0]);
      cur = cur.expression.expression;
    } else if (ts.isPropertyAccessExpression(cur)) cur = cur.expression;
    else if (ts.isAwaitExpression(cur) || ts.isParenthesizedExpression(cur)) cur = cur.expression;
    else return null;
  }
}

const ENGINE_REGISTRARS = new Set(['registerEngineHandler', 'registerTrackEngineHandler']);

/** A member name we can key on: plain or ES-private (`#foo`, whose text keeps the hash). */
const isMemberName = (n: ts.Node): n is ts.Identifier | ts.PrivateIdentifier => ts.isIdentifier(n) || ts.isPrivateIdentifier(n);

/** Names of the methods (and function-valued properties) a class declares. */
function classMembers(cls: ClassInfo): Set<string> {
  const names = new Set<string>();
  for (const m of cls.node.members) {
    if (ts.isMethodDeclaration(m) && isMemberName(m.name)) names.add(m.name.text);
    else if (ts.isPropertyDeclaration(m) && isMemberName(m.name) && m.initializer && (ts.isArrowFunction(m.initializer) || ts.isFunctionExpression(m.initializer))) names.add(m.name.text);
  }
  return names;
}

function enclosing(node: ts.Node, cls: ClassInfo | null): string {
  for (let n: ts.Node | undefined = node; n; n = n.parent) {
    if ((ts.isMethodDeclaration(n) || ts.isGetAccessor(n) || ts.isSetAccessor(n)) && isMemberName(n.name)) {
      return cls ? `${cls.name}.${n.name.text}` : n.name.text;
    }
    if (cls && ts.isPropertyDeclaration(n) && isMemberName(n.name) && n.initializer && (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer))) {
      return `${cls.name}.${n.name.text}`;
    }
    if (ts.isConstructorDeclaration(n)) return cls ? `${cls.name}.constructor` : 'constructor';
    if (!cls && ts.isFunctionDeclaration(n) && n.name) return n.name.text;
    if (!cls && ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer))) {
      return n.name.text;
    }
  }
  return cls ? cls.name : '<file>';
}

function constStrings(sf: ts.SourceFile): Map<string, string> {
  const m = new Map<string, string>();
  for (const st of sf.statements) {
    if (!ts.isVariableStatement(st)) continue;
    for (const d of st.declarationList.declarations) {
      const s = ts.isIdentifier(d.name) ? stringOf(d.initializer) : null;
      if (s !== null && ts.isIdentifier(d.name)) m.set(d.name.text, s);
    }
  }
  return m;
}

export function analyse(root: string, opts: AnalyseOptions): TraceModel {
  const base = path.resolve(opts.base ?? findBase(root));
  const files = listFiles(root, opts.tsconfig);
  const rel = (f: string) => toPosix(path.relative(base, f));

  const classes: ClassInfo[] = [];
  const sources: { sf: ts.SourceFile; file: string }[] = [];
  for (const f of files) {
    const sf = ts.createSourceFile(f, fs.readFileSync(f, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const file = rel(f);
    sources.push({ sf, file });
    for (const st of sf.statements) {
      if (ts.isClassDeclaration(st) && st.name) classes.push({ name: st.name.text, node: st, sf, file, props: ctorProps(st, sf) });
    }
  }

  const modules: ModuleEntry[] = [];
  const globalGuardSites: GlobalGuardSite[] = [];
  const moduleOf = new Map<string, string>();
  const controllers = new Set<string>();
  for (const c of classes) {
    const mod = decoratorsOf(c.node).map(decoratorCall).find((d) => d?.name === 'Module');
    if (!mod) continue;
    const obj = mod.args[0] && ts.isObjectLiteralExpression(mod.args[0]) ? mod.args[0] : null;
    modules.push({ name: c.name, imports: obj ? [...new Set(arrayProp(obj, 'imports', c.sf))].sort() : [] });
    if (obj) {
      for (const n of [...arrayProp(obj, 'providers', c.sf), ...arrayProp(obj, 'controllers', c.sf)]) if (!moduleOf.has(n)) moduleOf.set(n, c.name);
      for (const n of arrayProp(obj, 'controllers', c.sf)) controllers.add(n);
      for (const p of obj.properties) {
        if (!ts.isPropertyAssignment(p) || p.name.getText(c.sf) !== 'providers' || !ts.isArrayLiteralExpression(p.initializer)) continue;
        for (const el of p.initializer.elements) {
          if (!ts.isObjectLiteralExpression(el)) continue;
          const prop = (key: string) => el.properties.find((x): x is ts.PropertyAssignment => ts.isPropertyAssignment(x) && x.name.getText(c.sf) === key);
          const provide = prop('provide');
          const target = prop('useExisting') ?? prop('useClass');
          if (provide && target && ts.isIdentifier(provide.initializer) && provide.initializer.text === GLOBAL_GUARD_TOKEN) {
            globalGuardSites.push({ guard: refName(target.initializer, c.sf), file: c.file, line: lineOf(c.sf, el) });
          }
        }
      }
    }
  }

  const routes: RouteEntry[] = [];
  const services: ServiceEntry[] = [];
  const serviceNames = new Set<string>();
  for (const c of classes) {
    const decs = decoratorsOf(c.node).map(decoratorCall);
    const ctl = decs.find((d) => d?.name === 'Controller');
    if (ctl) {
      controllers.add(c.name);
      const a = ctl.args[0];
      let prefix = '';
      if (a) {
        const lit = stringOf(a);
        if (lit !== null) prefix = lit;
        else if (ts.isObjectLiteralExpression(a)) {
          const p = a.properties.find((x): x is ts.PropertyAssignment => ts.isPropertyAssignment(x) && x.name.getText(c.sf) === 'path');
          prefix = (p && stringOf(p.initializer)) ?? (p ? DYNAMIC : '');
        } else prefix = DYNAMIC;
      }
      const classGuards = guardsOf(c.node, c.sf);
      for (const m of c.node.members) {
        if (!ts.isMethodDeclaration(m) || !ts.isIdentifier(m.name)) continue;
        for (const d of decoratorsOf(m)) {
          const call = decoratorCall(d);
          const verb = call && Object.hasOwn(HTTP_DECORATORS, call.name) ? HTTP_DECORATORS[call.name] : undefined;
          if (!call || !verb) continue;
          const sub = call.args[0] ? (stringOf(call.args[0]) ?? DYNAMIC) : '';
          routes.push({
            method: verb,
            path: joinPath(prefix, sub),
            controller: c.name,
            handler: m.name.text,
            guards: [...new Set([...classGuards, ...guardsOf(m, c.sf)])],
            file: c.file,
            line: lineOf(c.sf, d),
          });
        }
      }
      continue;
    }
    if (decs.some((d) => d?.name === 'Injectable') && !decs.some((d) => d?.name === 'Module')) {
      serviceNames.add(c.name);
      services.push({
        name: c.name,
        module: moduleOf.get(c.name) ?? '<none>',
        methods: c.node.members.filter((m): m is ts.MethodDeclaration => ts.isMethodDeclaration(m) && ts.isIdentifier(m.name)).map((m) => (m.name as ts.Identifier).text).sort(),
        injects: [...c.props.values()],
        file: c.file,
      });
    }
  }

  const calls: CallEntry[] = [];
  const tableAccess: TableAccessEntry[] = [];
  const asyncs: AsyncEntry[] = [];
  const classByNode = new Map<ts.Node, ClassInfo>(classes.map((c) => [c.node, c]));

  for (const { sf, file } of sources) {
    const consts = constStrings(sf);
    const visit = (node: ts.Node, cls: ClassInfo | null) => {
      if (ts.isClassDeclaration(node)) {
        const info = classByNode.get(node) ?? null;
        if (info) {
          for (const d of decoratorsOf(node)) {
            const call = decoratorCall(d);
            if (call?.name !== 'QueueConsumer') continue;
            const queue = stringOf(call.args[0]) ?? DYNAMIC;
            const opt = call.args[1];
            let kinds: string[] = [];
            if (opt && ts.isObjectLiteralExpression(opt)) {
              for (const p of opt.properties) {
                if (ts.isPropertyAssignment(p) && p.name.getText(sf) === 'kinds' && ts.isArrayLiteralExpression(p.initializer)) {
                  kinds = p.initializer.elements.map((e) => stringOf(e) ?? (ts.isIdentifier(e) ? (consts.get(e.text) ?? e.text) : DYNAMIC));
                }
              }
            }
            const names = kinds.length ? kinds.map((k) => `${queue}:${k}`) : [queue];
            for (const name of names) asyncs.push({ at: info.name, kind: 'queue', name, file, line: lineOf(sf, d) });
          }
        }
        node.forEachChild((ch) => visit(ch, info));
        return;
      }
      // engine job handlers: registerEngineHandler('kind', handler). `this` as the handler means every method of the class
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && ENGINE_REGISTRARS.has(node.expression.text)) {
        const handler = node.arguments[1];
        const at = handler && handler.kind === ts.SyntaxKind.ThisKeyword && cls ? cls.name : enclosing(node, cls);
        if (!ENGINE_REGISTRARS.has(at)) asyncs.push({ at, kind: 'engine', name: stringOf(node.arguments[0]) ?? DYNAMIC, file, line: lineOf(sf, node) });
      }
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const fn = node.expression.name.text;
        const recv = node.expression.expression;
        const at = enclosing(node, cls);
        const line = lineOf(sf, node);
        const op = Object.hasOwn(TABLE_CALLS, fn) ? TABLE_CALLS[fn] : undefined;
        if (op) {
          let table = tableArg(node.arguments[0]);
          if (table !== DYNAMIC) {
            const schema = schemaOf(recv);
            if (schema && !table.includes('.')) table = `${schema}.${table}`;
          }
          tableAccess.push({ at, table, op, file, line });
          if (/outbox/i.test(table)) asyncs.push({ at, kind: 'outbox', name: table, file, line });
        }
        // this.<method>() inside the same class (private and async included) is an edge to that method
        if (cls && recv.kind === ts.SyntaxKind.ThisKeyword && classMembers(cls).has(fn) && at !== `${cls.name}.${fn}`) calls.push({ from: at, to: `${cls.name}.${fn}`, file, line });
        const prop = thisProp(recv);
        const injected = cls && prop ? cls.props.get(prop) : undefined;
        if (cls && injected) {
          if (serviceNames.has(injected) || classes.some((k) => k.name === injected)) calls.push({ from: at, to: `${injected}.${fn}`, file, line });
          if (injected === 'EventBus' && fn === 'subscribe') asyncs.push({ at, kind: 'event', name: stringOf(node.arguments[0]) ?? DYNAMIC, file, line });
          // system scheduler jobs: this.schedulers.registerHandler('id', fn); the callback's calls hang off the registering method
          if (injected === 'SystemSchedulers' && fn === 'registerHandler') asyncs.push({ at, kind: 'scheduler', name: stringOf(node.arguments[0]) ?? DYNAMIC, file, line });
          if (fn === 'enqueue' && OUTBOX_TYPE.test(injected)) asyncs.push({ at, kind: 'outbox', name: injected, file, line });
        }
      }
      node.forEachChild((ch) => visit(ch, cls));
    };
    visit(sf, null);
  }

  const by = <T>(get: (x: T) => (string | number)[]) => (a: T, b: T) => {
    const x = get(a);
    const y = get(b);
    for (let i = 0; i < x.length; i++) {
      if (x[i]! < y[i]!) return -1;
      if (x[i]! > y[i]!) return 1;
    }
    return 0;
  };
  const uniq = <T>(xs: T[]) => [...new Map(xs.map((x) => [JSON.stringify(x), x])).values()];

  return {
    globalGuards: globalGuardSites.map((g) => g.guard),
    globalGuardSites,
    modules: modules.sort(by((m) => [m.name])),
    routes: routes.sort(by((r) => [r.path, r.method, r.controller, r.handler, r.file, r.line])),
    services: services.sort(by((s) => [s.name, s.file])),
    calls: uniq(calls).sort(by((c) => [c.from, c.to, c.file, c.line])),
    tableAccess: uniq(tableAccess).sort(by((t) => [t.at, t.table, t.op, t.file, t.line])),
    async: uniq(asyncs).sort(by((a) => [a.kind, a.name, a.at, a.file, a.line])),
  };
}
