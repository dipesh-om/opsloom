// Workspace configuration as code, task 16c-2b-2: the fixture package of the format (packages/config-format/src/__fixtures__/pkg) applied to an empty
// workspace comes back from the export file for file. The compared set is what a workspace export can hold: environments/ and tests/access/ are
// package-only files, and the rows of a config table (fee_schemes) wait for Task 17, so those are left out of both sides (`normalised`). Differences are
// reported by path only, never a value.
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { diffPackages, hashModel, parsePackage, renderPackage, resolvePlaceholders, type PackageFiles, type PackageModel } from '@wb/config-format';
import type { TenantContext } from '../../src/common/request-context';
import { ConfigApplyService } from '../../src/modules/config/apply/config-apply.service';
import { ConfigExportService } from '../../src/modules/config/export/config-export.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, closeAdminSql } from '../support/db';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { SEED } from '../support/tokens';

jest.setTimeout(240_000);

const ROOT = join(__dirname, '..', '..', '..', '..', 'packages', 'config-format', 'src', '__fixtures__', 'pkg');
let t: TestApp;
let exporter: ConfigExportService;
let svc: ConfigApplyService;
let seq = 0;

function fixtureFiles(): PackageFiles {
  const files: PackageFiles = new Map();
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else files.set(relative(ROOT, p).split(sep).join('/'), readFileSync(p, 'utf8'));
    }
  };
  walk(ROOT);
  return files;
}

/** The values of the fixture's placeholders (an environment supplies them; the export writes the resolved text). */
const VALUES = { CRM_BASE_URL: 'https://crm.example.test' };

/**
 * The fixture as a workspace export can hold it (see the header): no environments, no access tests, fee_schemes as a plain table with no rows, and the
 * placeholders resolved as the apply resolves them (a workspace holds the value, never the placeholder), and the date a rule takes effect set to today: an apply takes
 * no rule version that starts in the past and the calculated column needs the rule in force, so the only date an apply can take is the day it is made.
 */
function normalised(): PackageModel {
  const parsed = parsePackage(fixtureFiles());
  expect(parsed.issues).toEqual([]);
  const resolved = resolvePlaceholders(parsed.model, VALUES);
  expect(resolved.unresolved).toEqual([]);
  const model = resolved.model;
  model.rules.late_fee!.rule.effectiveFrom = new Date().toISOString().slice(0, 10);
  model.environments = {};
  model.accessTests = {};
  const fees = model.tables.fee_schemes!;
  delete fees.rows;
  fees.table.data = 'operational';
  delete fees.table.rowKey;
  return model;
}

/** Paths whose text differs, and paths only one side has: by path only. */
function differences(want: PackageFiles, got: PackageFiles): { missing: string[]; extra: string[]; changed: string[] } {
  return {
    missing: [...want.keys()].filter((p) => !got.has(p)).sort(),
    extra: [...got.keys()].filter((p) => !want.has(p)).sort(),
    changed: [...want].filter(([p, text]) => got.has(p) && got.get(p) !== text).map(([p]) => p).sort(),
  };
}

beforeAll(async () => {
  t = await createTestApp();
  exporter = t.app.get(ConfigExportService);
  svc = t.app.get(ConfigApplyService);
});
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
  await closeAdminSql();
});

describe('[platform] config apply: the fixture package round trip', () => {
  it('apply the fixture to an empty workspace, then the export equals the fixture file for file; applying again changes nothing', async () => {
    // the journal is an instruction the apply follows, not workspace data: the export holds none, so the expected side holds none
    const expected = normalised();
    expected.renames = [];
    const want = renderPackage(expected);
    const ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'admin' }, 'car-handover-demo')).id;
    const ctx = (): TenantContext => ({ workspaceId: ws, actor: { kind: 'user', userId: SEED.users.bob, roles: ['admin'], attributes: {} }, requestId: `req-cfg-fixture-${++seq}` });
    const go = async (): Promise<void> => {
      const planHash = hashModel(renderPackage(await exporter.exportModel(ctx())));
      try {
        await svc.applyModel(ctx(), normalised(), { planHash, approvedBy: SEED.users.carol, deployment: { environment: 'production', commit: 'c0ffee3' }, values: VALUES });
      } catch (e) {
        // the code and the changed ids only (the refusal carries no value)
        const x = e as { code?: string; details?: unknown };
        throw new Error(`apply refused: ${x.code} ${JSON.stringify(x.details)}`);
      }
    };
    // every kind of version a second apply could write again: forms, functions, rules and workflows
    const versions = async (): Promise<Record<string, number>> =>
      Object.fromEntries(
        await Promise.all(
          ['form_versions', 'function_versions', 'rule_versions', 'workflow_versions'].map(async (tbl) => [tbl, Number((await adminSql<{ n: string }>(`select count(*)::text n from public.${tbl} where workspace_id = $1`, [ws]))[0]!.n)] as const),
        ),
      );

    // the fixture links its credentials to a named secret; a person sets it (a fictional value)
    await as('alice').put(`/v1/workspaces/${ws}/config/secrets/CRM_KEY`).send({ value: 'fictional-crm-key-1' }).expect(200);

    await go();
    const first = await exporter.exportFiles(ctx());
    expect(differences(want, first)).toEqual({ missing: [], extra: [], changed: [] });

    // the plan of a second apply is empty: the exported model differs from the desired one in nothing (the journal is an instruction, not workspace data)
    expect(diffPackages(await exporter.exportModel(ctx()), expected, { appliedRenames: new Set() })).toEqual([]);

    const before = await versions();
    expect(Object.values(before).every((x) => x >= 1)).toBe(true);
    await go();
    expect(differences(want, await exporter.exportFiles(ctx()))).toEqual({ missing: [], extra: [], changed: [] });
    expect(await versions()).toEqual(before);
  });
});
