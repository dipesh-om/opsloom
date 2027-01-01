#!/usr/bin/env node
// Dead-object candidates for the init file, as a Markdown evidence table for the cleanup PR (spec §3.2).
// Read-only: it prints, it never edits a file. Usage: node scripts/db-dead-objects.mjs [--init <file>]
import { readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { scanLegacy } from './lib/db/baseline.mjs';
import { SEARCH_PATHS, searchFiles, tokensOf, candidates, supabaseLeftovers, definedObjects, defaultInitFile } from './lib/db/dead-objects.mjs';

const args = process.argv.slice(2);
const at = args.indexOf('--init');
if (args.some((a, i) => a !== '--init' && i !== at + 1)) { console.error('usage: node scripts/db-dead-objects.mjs [--init <file>]'); process.exit(2); }
const explicit = at >= 0 ? args[at + 1] : undefined;
if (at >= 0 && !explicit) { console.error('--init needs a file'); process.exit(2); }

let initFile;
try { initFile = defaultInitFile({ explicit, exists: existsSync }); } catch (err) { console.error(err.message); process.exit(2); }
if (!existsSync(initFile)) { console.error(`init file not found: ${initFile}`); process.exit(2); }

const initSql = readFileSync(initFile, 'utf8');
const tracked = execFileSync('git', ['ls-files', '--', ...SEARCH_PATHS], { encoding: 'utf8' }).split('\n').filter(Boolean);
const files = searchFiles(tracked);
const repoTokens = new Set();
for (const f of files) for (const t of tokensOf(readFileSync(f, 'utf8'))) repoTokens.add(t);

const defined = definedObjects(initSql);
const found = candidates({ initSql, repoTokens });
console.log(`Scope: ${initFile} (${defined.length} defined objects) against ${files.length} tracked files under ${SEARCH_PATHS.join(', ')}; schema.generated.ts is excluded.`);
console.log(`\n${found.length} candidate(s). A candidate has no reference from another SQL object and its bare name appears nowhere in the searched files. Review each by hand before removing it.\n`);
console.log(`| kind | object | line in ${initFile.split('/').pop()} | internal refs | repo refs |`);
console.log('| --- | --- | --- | --- | --- |');
for (const o of found) console.log(`| ${o.kind} | ${o.schema}.${o.name} | ${o.line} | 0 | 0 |`);
const left = supabaseLeftovers(initSql);
console.log(`\nSupabase leftovers (grants or policies to anon, authenticated, service_role): ${left.length}`);
for (const l of left) console.log(`- line ${l.line}: ${l.text}`);
const legacy = scanLegacy(initSql);
console.log(`\nLegacy pattern hits: ${Object.keys(legacy).length ? '' : 'none'}`);
for (const [k, n] of Object.entries(legacy)) console.log(`- ${k}: ${n}`);
