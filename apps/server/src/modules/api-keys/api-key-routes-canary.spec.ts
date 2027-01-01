import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

// CE-A3: an API key resolves to its own access (`Actor.apiKeyId`, masked columns fail closed) only where code asks the access
// layer. A production route reachable by a key must be listed here with a canary that proves
// a masked column never leaves it (design ce-a3-masking.md §5, r21c carry-forward B). This test fails until it is.
// route file (relative to src/) -> the int-spec (relative to test/integration/) holding its canary; the file must exist and mention `masked`.
const KEY_ROUTES_WITH_MASK_CANARY: Record<string, string> = {
  'modules/config/config.controller.ts': 'config_auth.int-spec.ts',
  'modules/migration/migration.controller.ts': 'migration_mask_canary.int-spec.ts',
};

const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') && !p.endsWith('.spec.ts') ? [p] : [];
  });

describe('[security] [access] API-key reachable routes', () => {
  const root = join(__dirname, '..', '..', '..');
  const src = join(root, 'src');
  test('every route declaring @ApiKeyScope is listed with a masked-column canary that exists', () => {
    // a decorator line, anywhere in src/ (comments that name it are not routes); the decorator's own definition is skipped
    const declared = walk(src).filter((f) => !f.endsWith('api-key.decorators.ts') && /^\s*@ApiKeyScope\(/m.test(readFileSync(f, 'utf8')));
    const rel = declared.map((f) => f.slice(src.length + 1)).sort();
    expect(rel).toEqual(Object.keys(KEY_ROUTES_WITH_MASK_CANARY).sort());
    for (const canary of Object.values(KEY_ROUTES_WITH_MASK_CANARY)) {
      expect(readFileSync(join(root, 'test', 'integration', canary), 'utf8')).toMatch(/masked/);
    }
  });
});
