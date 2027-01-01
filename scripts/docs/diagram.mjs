#!/usr/bin/env node
// Provenance and generation for archify diagrams.
//   node scripts/docs/diagram.mjs stamp <src.json> [--archify <dir>]
//   node scripts/docs/diagram.mjs finalize <src.json> [--archify <dir>]
// Exit: 0 pass, 1 archify gate failed, 2 usage, 3 environment.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { finalize, resolveArchify } from './lib/archify.mjs';
import { parseTypes } from './lib/diagrams.mjs';
import { EnvError } from './lib/walk.mjs';

class Usage extends Error {}

function gitOut(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new EnvError(`git ${args.join(' ')} failed in ${cwd}: ${(r.stderr || '').trim()}`);
  return r.stdout.trim();
}

function locate(arg) {
  if (!arg) throw new Usage('missing <src.json>');
  const src = path.resolve(arg);
  const dir = path.dirname(src);
  if (path.basename(dir) !== 'src' || !src.endsWith('.json') || !fs.existsSync(src)) throw new Usage(`${arg} is not an existing <folder>/src/<name>.json`);
  return { src, dir, folder: path.dirname(dir), name: path.basename(src, '.json') };
}

export function webUrl(raw) {
  let u = raw.trim();
  const scp = /^[^@/:]+@([^:/]+):(.+)$/.exec(u);
  if (scp) u = `https://${scp[1]}/${scp[2]}`;
  u = u.replace(/^ssh:\/\/(?:[^@/]+@)?/, 'https://').replace(/^(\w+:\/\/)[^@/]*@/, '$1');
  return u.replace(/\.git$/, '').replace(/\/$/, '');
}

function stamp(arg) {
  const { src, dir } = locate(arg);
  const root = gitOut(dir, ['rev-parse', '--show-toplevel']);
  const url = webUrl(gitOut(root, ['remote', 'get-url', 'origin']));
  let revision;
  try {
    revision = gitOut(root, ['merge-base', 'HEAD', 'origin/main']);
  } catch {
    throw new EnvError('no origin/main to take the merge-base with (git fetch origin main)');
  }
  const data = JSON.parse(fs.readFileSync(src, 'utf8'));
  data.meta = { ...(data.meta ?? {}), repository: { url, provider: 'github', link_mode: 'web', revision }, quality_profile: 'showcase' };
  fs.writeFileSync(src, `${JSON.stringify(data, null, 2)}\n`);
  console.log(`stamped ${path.relative(process.cwd(), src)} at ${revision.slice(0, 12)}`);
  return 0;
}

function finalizeCmd(arg, archifyFlag) {
  const { src, dir, folder, name } = locate(arg);
  const typesFile = path.join(dir, 'TYPES.txt');
  if (!fs.existsSync(typesFile)) throw new Usage(`${typesFile} not found`);
  const type = parseTypes(fs.readFileSync(typesFile, 'utf8')).entries.find((e) => e.name === name)?.type;
  if (!type) throw new Usage(`${name} has no valid "<name> <type>" line in ${typesFile}`);
  const archify = resolveArchify(archifyFlag);
  if (!process.env.ARCHIFY_CHROME) throw new EnvError('ARCHIFY_CHROME is not set (e.g. ~/.local/bin/archify-chrome)');
  const root = gitOut(dir, ['rev-parse', '--show-toplevel']);
  const outDir = path.join(os.tmpdir(), 'archify', name);
  fs.mkdirSync(outDir, { recursive: true });
  const html = path.join(folder, `${name}.html`);
  const r = finalize(type, src, html, root, outDir, archify);
  for (const side of ['delivery', 'delivery-pending']) fs.rmSync(path.join(folder, `${name}.${side}.json`), { force: true });
  let receipt = r.stdout.trim();
  try {
    const j = JSON.parse(receipt);
    receipt = JSON.stringify({ ok: j.ok, status: j.status, failedStage: j.failedStage, diagnostics: (j.diagnostics ?? []).slice(0, 8).map((d) => `${d.code}: ${d.message}`) });
  } catch {}
  console.log(receipt || r.stderr.trim());
  if (r.status !== 0) {
    console.error(`diagram: archify finalize failed for ${name}; repair per archify's delivery contract and rerun`);
    return 1;
  }
  return 0;
}

try {
  const argv = process.argv.slice(2);
  const ai = argv.indexOf('--archify');
  const archifyFlag = ai >= 0 ? argv.splice(ai, 2)[1] : null;
  const [cmd, file, ...extra] = argv;
  if (extra.length || !['stamp', 'finalize'].includes(cmd)) throw new Usage('usage: diagram.mjs stamp|finalize <src.json> [--archify <dir>]');
  process.exit(cmd === 'stamp' ? stamp(file) : finalizeCmd(file, archifyFlag));
} catch (e) {
  if (e instanceof Usage) {
    console.error(`diagram: ${e.message}`);
    process.exit(2);
  }
  if (e instanceof EnvError) {
    console.error(`diagram: ${e.message}`);
    process.exit(3);
  }
  throw e;
}
