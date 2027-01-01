#!/usr/bin/env node
// The docs gate: named structural rules over a repo's docs.
//
//   node scripts/docs/check.mjs [--root <dir>] [--profile platform|workspace] [--only a,b] [--skip a,b]
//                               [--warn a,b] [--archify <dir>] [--stale-days <n>]
//
// Prints `<file>: <rule>: <detail>` per finding (`warning: ` prefix for --warn rules) and a summary line.
// Exit: 0 ok, 1 problems, 2 bad usage, 3 environment.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { atlasCoverage, diagramPairs, diagramRender, diagramSources, diagramStale, indexRule } from './lib/diagrams.mjs';
import { codeRefs, customerNames, images, layout, links, personal, snippets } from './lib/rules.mjs';
import { EnvError, listFiles, readText } from './lib/walk.mjs';

export const RULES = { layout, links, 'code-refs': codeRefs, 'customer-names': customerNames, personal, images, snippets,
  'diagram-pairs': diagramPairs, 'diagram-render': diagramRender, 'diagram-sources': diagramSources, 'diagram-stale': diagramStale, 'atlas-coverage': atlasCoverage, index: indexRule };
const WORKSPACE_RULES = ['links', 'personal', 'snippets', 'diagram-pairs', 'diagram-render', 'diagram-sources', 'diagram-stale', 'index'];
const VALUE_FLAGS = ['--root', '--profile', '--only', '--skip', '--warn', '--archify', '--stale-days'];

class UsageError extends Error {}

export function parseArgs(argv) {
  const opts = { root: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..'), profile: 'platform', only: null, skip: [], warn: [], archify: null, staleDays: 30 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!VALUE_FLAGS.includes(a)) throw new UsageError(`unknown flag ${a}`);
    const v = argv[++i];
    if (v === undefined || v.startsWith('--')) throw new UsageError(`${a} needs a value`);
    if (a === '--root') opts.root = path.resolve(v);
    else if (a === '--profile') opts.profile = v;
    else if (a === '--archify') opts.archify = v;
    else if (a === '--stale-days') {
      opts.staleDays = Number(v);
      if (!Number.isFinite(opts.staleDays) || opts.staleDays < 0) throw new UsageError('--stale-days needs a number');
    } else opts[a.slice(2)] = v.split(',').filter(Boolean);
  }
  if (!['platform', 'workspace'].includes(opts.profile)) throw new UsageError(`unknown profile ${opts.profile}`);
  for (const list of [opts.only ?? [], opts.skip, opts.warn]) {
    for (const r of list) if (!(r in RULES)) throw new UsageError(`unknown rule ${r} (rules: ${Object.keys(RULES).join(', ')})`);
  }
  return opts;
}

export function run(opts) {
  const files = listFiles(opts.root);
  const abs = (p) => path.join(opts.root, p);
  const ctx = {
    root: opts.root,
    files,
    profile: opts.profile,
    read: (p) => readText(opts.root, p),
    exists: (p) => fs.existsSync(abs(p)),
    archify: opts.archify,
    staleDays: opts.staleDays,
  };
  const base = opts.profile === 'workspace' ? WORKSPACE_RULES : Object.keys(RULES);
  const names = Object.keys(RULES).filter((r) => (opts.only ? opts.only.includes(r) : base.includes(r)) && !opts.skip.includes(r));
  const problems = new Map();
  const lines = [];
  let warnings = 0;
  for (const name of names) {
    const warn = opts.warn.includes(name);
    for (const x of RULES[name](ctx)) {
      lines.push(`${warn ? 'warning: ' : ''}${x.file}: ${x.rule}: ${x.detail}`);
      if (warn) warnings++;
      else problems.set(name, (problems.get(name) ?? 0) + 1);
    }
  }
  const total = [...problems.values()].reduce((a, b) => a + b, 0);
  const tail = warnings ? ` (${warnings} warning(s))` : '';
  lines.push(total === 0 ? `docs-check: ok${tail}` : `docs-check: ${total} problem(s) — ${[...problems].map(([r, n]) => `${r} ${n}`).join(', ')}${tail}`);
  return { lines, code: total === 0 ? 0 : 1 };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { lines, code } = run(parseArgs(process.argv.slice(2)));
    console.log(lines.join('\n'));
    process.exit(code);
  } catch (e) {
    if (e instanceof UsageError) {
      console.error(`docs-check: ${e.message}`);
      process.exit(2);
    }
    if (e instanceof EnvError) {
      console.error(`docs-check: ${e.message}`);
      process.exit(3);
    }
    throw e;
  }
}
