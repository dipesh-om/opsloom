#!/usr/bin/env node
// Fails when a commit in <base>..<head> has an author or committer address that is not in the allow file.
// usage: node scripts/ci/check-commit-authors.mjs <base> [head=HEAD] [allow-file=.github/commit-authors.allow]
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

/**
 * The allow file: one address per line (# starts a comment) plus three directives:
 *   legacy-until <ISO date>   made-up addresses listed with `legacy` are tolerated on commits whose COMMITTER DATE is before it
 *   legacy <address>          a made-up address pushed before the rule (r@x ...); later commits with it fail
 *   committer-only <address>  allowed as COMMITTER only (GitHub's web-flow: it never authors a commit of ours)
 *   merge-by <address>        a merge commit committed by this address (GitHub's web-flow: the Update-branch button, authored as the account's own mailbox) needs no author match
 */
export function parseAllow(text) {
  const allowed = new Set();
  const legacy = new Set();
  const mergeBy = new Set();
  const committerOnly = new Set();
  let until = null;
  for (const raw of text.split('\n')) {
    const l = raw.replace(/#.*$/, '').trim();
    if (!l) continue;
    const m = /^(legacy-until|legacy|merge-by|committer-only)\s+(\S+)$/i.exec(l);
    if (!m) allowed.add(l.toLowerCase());
    else if (m[1].toLowerCase() === 'legacy-until') {
      until = Date.parse(m[2]);
      if (Number.isNaN(until)) throw new Error(`bad date in legacy-until: ${m[2]}`);
    } else ({ legacy, 'merge-by': mergeBy, 'committer-only': committerOnly })[m[1].toLowerCase()].add(m[2].toLowerCase());
  }
  return { allowed, legacy, mergeBy, committerOnly, until };
}

/** @param {string} log output of `git log --format=%H%x00%ae%x00%ce%x00%cI%x00%P` (fields split on NUL; %ae/%ce are the RAW addresses, never .mailmap-mapped) */
export function offenders(log, list) {
  const bad = [];
  for (const line of log.split('\n').filter(Boolean)) {
    const [sha, ae, ce, date, parents] = line.split('\0');
    const isMerge = (parents ?? '').trim().split(/\s+/).filter(Boolean).length > 1;
    const old = list.until !== null && Date.parse(date) < list.until;
    const ok = (a) => list.allowed.has(a.toLowerCase()) || (old && list.legacy.has(a.toLowerCase()));
    const okCommitter = (a) => ok(a) || list.committerOnly.has(a.toLowerCase());
    const webMerge = isMerge && list.mergeBy.has((ce ?? '').toLowerCase());
    const wrong = [];
    if (!webMerge && !ok(ae ?? '')) wrong.push(ae);
    if (!okCommitter(ce ?? '') && !wrong.includes(ce)) wrong.push(ce);
    if (wrong.length) bad.push({ sha: sha.slice(0, 9), author: ae, committer: ce, wrong });
  }
  return bad;
}

export function check(base, head = 'HEAD', allowFile = '.github/commit-authors.allow', cwd = process.cwd()) {
  const allowed = parseAllow(fs.readFileSync(allowFile, 'utf8'));
  if (allowed.allowed.size === 0 && allowed.committerOnly.size === 0) throw new Error(`${allowFile} lists no address`);
  const log = execFileSync('git', ['log', `${base}..${head}`, '--format=%H%x00%ae%x00%ce%x00%cI%x00%P'], { cwd, encoding: 'utf8' });
  return offenders(log, allowed);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [base, head, allow] = process.argv.slice(2);
  if (!base) {
    console.error('usage: check-commit-authors.mjs <base> [head] [allow-file]');
    process.exit(2);
  }
  const bad = check(base, head, allow);
  for (const b of bad) console.error(`commit ${b.sha}: author ${b.author}, committer ${b.committer} (not allowed: ${b.wrong.join(', ')})`);
  if (bad.length) {
    console.error(`${bad.length} commit(s) outside .github/commit-authors.allow. Fix UNPUSHED commits with: git commit --amend --reset-author --no-edit (never rewrite pushed history; ask first).`);
    process.exit(1);
  }
  console.log('commit authors: all commits in the range are on the allow list');
}
