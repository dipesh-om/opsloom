#!/usr/bin/env node
// Writes <diagram-folder>/index.html from src/TYPES.txt and each diagram's meta.
//   node scripts/docs/index.mjs <diagram-folder> [--check]
// Exit: 0 written or up to date, 1 --check and it differs, 2 usage.
import fs from 'node:fs';
import path from 'node:path';
import { indexEntries, parseTypes, renderIndex } from './lib/diagrams.mjs';

const args = process.argv.slice(2);
const check = args.includes('--check');
const rest = args.filter((a) => a !== '--check');
if (rest.length !== 1 || rest[0].startsWith('--')) {
  console.error('usage: node scripts/docs/index.mjs <diagram-folder> [--check]');
  process.exit(2);
}
const folder = path.resolve(rest[0]);
const typesFile = path.join(folder, 'src', 'TYPES.txt');
if (!fs.existsSync(typesFile)) {
  console.error(`index: ${typesFile} not found`);
  process.exit(2);
}
const { entries } = parseTypes(fs.readFileSync(typesFile, 'utf8'));
const readJson = (n) => {
  try {
    return JSON.parse(fs.readFileSync(path.join(folder, 'src', `${n}.json`), 'utf8'));
  } catch {
    return null;
  }
};
const html = renderIndex(indexEntries(entries, readJson));
const target = path.join(folder, 'index.html');
const current = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : null;
if (check) {
  if (current === html) process.exit(0);
  console.error(`index: ${target} is out of date`);
  process.exit(1);
}
if (current !== html) fs.writeFileSync(target, html);
process.exit(0);
