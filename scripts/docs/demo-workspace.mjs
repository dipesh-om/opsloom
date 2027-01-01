#!/usr/bin/env node
// Writes the "Demo workspace" reference pages: `wb docs generate` over examples/sample-ops into apps/docs/generated/demo-workspace.
// Run by the docs site before dev and build (apps/docs prebuild/predev). Reads files only; no network.
import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const out = join(root, 'apps/docs/generated/demo-workspace');
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const r = spawnSync(process.execPath, [join(root, 'packages/cli/bin/wb.mjs'), 'docs', 'generate', '--package', join(root, 'examples/sample-ops'), '--out', out], { stdio: 'inherit' });
if (r.status !== 0) process.exit(r.status ?? 1);
writeFileSync(join(out, '_category_.json'), `${JSON.stringify({ label: 'Demo workspace', position: 1, link: { type: 'doc', id: 'demo-workspace/index' } }, null, 2)}\n`);
