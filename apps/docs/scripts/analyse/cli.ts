import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { analyse } from './analyse.ts';

const { values } = parseArgs({
  options: {
    root: { type: 'string' },
    out: { type: 'string' },
    tsconfig: { type: 'string' },
    base: { type: 'string' }, // file names are relative to it; default: the repository that holds --root
    check: { type: 'boolean', default: false },
  },
  strict: true,
});

if (!values.root || !values.out) {
  console.error('usage: node apps/docs/scripts/analyse/cli.ts --root <dir> --out <file> [--tsconfig <file>] [--base <dir>] [--check]');
  process.exit(2);
}

// Default tsconfig: the one beside the sources, else the one in their parent (apps/server/tsconfig.json for apps/server/src).
const candidates = [path.join(values.root, 'tsconfig.json'), path.join(values.root, '..', 'tsconfig.json')];
const tsconfig = values.tsconfig ?? candidates.find((c) => fs.existsSync(c)) ?? candidates[0]!;

const text = JSON.stringify(analyse(values.root, { tsconfig, base: values.base }), null, 2) + '\n';

if (values.check) {
  const current = fs.existsSync(values.out) ? fs.readFileSync(values.out, 'utf8') : null;
  if (current !== text) {
    const extra = values.tsconfig ? ` --tsconfig ${values.tsconfig}` : '';
    console.error(`${values.out} is stale. Regenerate it with:\n  node apps/docs/scripts/analyse/cli.ts --root ${values.root} --out ${values.out}${extra}`);
    process.exit(1);
  }
  console.log(`${values.out} is up to date`);
} else {
  fs.mkdirSync(path.dirname(path.resolve(values.out)), { recursive: true });
  fs.writeFileSync(values.out, text);
  console.log(`wrote ${values.out}`);
}
