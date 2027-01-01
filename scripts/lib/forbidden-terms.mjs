// The words the guards refuse live in scripts/forbidden-terms.txt, one per line (`#` starts a comment). The public snapshot
// leaves that file out (scripts/public/exclude.txt), so a guard that needs it skips with a printed line when it is absent.
import fs from 'node:fs';
import path from 'node:path';

export const TERMS_FILE = 'scripts/forbidden-terms.txt';
export const ABSENT_MESSAGE = 'forbidden-terms.txt absent: skipped';

export const parseTerms = (text) => text.split('\n').map((l) => l.replace(/#.*/, '').trim()).filter(Boolean);

/** The terms of the repo at `root`, or null when the file is not there (public CI). */
export function loadTerms(root) {
  const p = path.join(root, TERMS_FILE);
  return fs.existsSync(p) ? parseTerms(fs.readFileSync(p, 'utf8')) : null;
}

/** `skip` option for a node:test case that needs the terms: prints the line and returns it, or false when the terms are there. */
export function skipWithout(terms) {
  if (terms && terms.length) return false;
  console.log(ABSENT_MESSAGE);
  return ABSENT_MESSAGE;
}

export const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** One case-insensitive regex that matches any term; null for no terms. */
export const termRe = (terms) => (terms && terms.length ? new RegExp(terms.map(escapeRe).join('|'), 'i') : null);
