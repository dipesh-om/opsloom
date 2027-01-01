import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineKitConfig } from '@wb/test-kit/config';

const here = dirname(fileURLToPath(import.meta.url));

// The package under test is this example, on the `local` environment (environments/local.yaml).
process.env.WB_TEST_PKG_DIR ??= join(here, '..');
process.env.WB_TEST_ENV ??= 'local';

export default defineKitConfig({ testDir: join(here, 'journeys'), fixturesDir: join(here, 'fixtures') });
