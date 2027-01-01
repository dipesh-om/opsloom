import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { mergeReviews, VERDICTS, type ReviewExport, type ReviewRecord } from '@wb/docs-review';
import { packageModel } from '../docs/package-model.ts';
import { renderPackage } from '../docs/render-package.ts';
import { CliError, clean, type ExitCode, type Out } from '../output.ts';

/** `wb docs generate --package <dir> --out <dir>`: MDX pages for a workspace package, built from its files only (no server, no network). */
export function docsGenerate(out: Out, opts: { package?: string; out?: string }): ExitCode {
  if (!opts.package) throw new CliError(2, 'wb docs generate needs --package <dir>');
  if (!opts.out) throw new CliError(2, 'wb docs generate needs --out <dir>');
  let isDir = false;
  try {
    isDir = statSync(opts.package).isDirectory();
  } catch {
    /* reported below */
  }
  if (!isDir) throw new CliError(1, `cannot read the package directory ${clean(opts.package)}`, 'config');
  const pages = renderPackage(packageModel(opts.package), opts.out);
  out.result({ command: 'docs generate', pages: pages.length }, [`Wrote ${pages.length} files to ${clean(opts.out, 300)}.`]);
  return 0;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function readJson(path: string, what: string): unknown {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    throw new CliError(1, `cannot read ${what} ${clean(path)}`, 'local_io');
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new CliError(1, `${what} ${clean(path)} is not valid JSON`, 'config');
  }
}

function asReview(v: unknown): ReviewRecord | null {
  if (!isObj(v)) return null;
  const { id, hash, verdict, text, reviewer, at } = v;
  if (typeof id !== 'string' || typeof hash !== 'string' || typeof text !== 'string' || typeof reviewer !== 'string' || typeof at !== 'string') return null;
  if (typeof verdict !== 'string' || !(VERDICTS as readonly string[]).includes(verdict)) return null;
  return { id, hash, verdict: verdict as ReviewRecord['verdict'], text, reviewer, at };
}

function asExport(v: unknown, path: string): ReviewExport {
  const bad = new CliError(1, `${clean(path)} is not a review export (expected site, reviewer, exportedAt and reviews)`, 'config');
  if (!isObj(v) || typeof v.site !== 'string' || typeof v.reviewer !== 'string' || typeof v.exportedAt !== 'string' || !Array.isArray(v.reviews)) throw bad;
  const reviews = v.reviews.map(asReview);
  if (reviews.some((r) => r === null)) throw bad;
  return { site: v.site, reviewer: v.reviewer, exportedAt: v.exportedAt, reviews: reviews as ReviewRecord[] };
}

/** `wb docs import-reviews <files…> --current <items.json> --out <file>`: the newest review of each item across the exports.
 *  Nothing is written unless every input is valid and the exports are for one site. */
export function importReviews(out: Out, opts: { cwd: string; files: string[]; current: string | undefined; out: string | undefined }): ExitCode {
  if (opts.files.length === 0 || !opts.current || !opts.out) {
    throw new CliError(1, 'usage: wb docs import-reviews <export.json…> --current <items.json> --out <reviews/site.json>');
  }
  const exports = opts.files.map((f) => asExport(readJson(resolve(opts.cwd, f), 'review export'), f));
  const sites = [...new Set(exports.map((e) => e.site))];
  if (sites.length !== 1) throw new CliError(1, `the exports are for different sites (${sites.map((s) => clean(s, 60)).join(', ')})`, 'config');
  const currentRaw = readJson(resolve(opts.cwd, opts.current), '--current file');
  if (!isObj(currentRaw) || Object.values(currentRaw).some((h) => typeof h !== 'string')) {
    throw new CliError(1, '--current must be a JSON object mapping each item id to its content hash', 'config');
  }
  const merged = mergeReviews(exports, currentRaw as Record<string, string>);
  const target = resolve(opts.cwd, opts.out);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, JSON.stringify({ site: sites[0], reviews: merged.reviews, changedSince: merged.changedSince }, null, 2) + '\n');
  out.result(
    { command: 'docs import-reviews', site: sites[0], reviews: merged.reviews.length, changedSince: merged.changedSince.length, out: opts.out },
    [`Wrote ${merged.reviews.length} reviews to ${clean(opts.out)}; ${merged.changedSince.length} changed since they were reviewed.`],
  );
  return 0;
}
