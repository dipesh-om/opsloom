import { CATALOG_SQL, NON_PLATFORM_SCHEMAS, TRIGGERS_SQL, catalogProblems, columnKind, neverIncludedProblems, unsentStatuses, type CatalogColumn } from './catalog';
import { EXCLUDED, EXCLUDED_CLASSES, INCLUDED, checksumSkip } from './table-lists';

const col = (table: string, column: string, generated = false): CatalogColumn => ({ table, column, generated });

describe('[tenancy] workspace move table lists', () => {
  it('has no table on both lists', () => {
    const both = Object.keys(INCLUDED).filter((t) => t in EXCLUDED);
    expect(both).toEqual([]);
  });

  it('gives every exclusion a class from the spec and a reason', () => {
    for (const [table, e] of Object.entries(EXCLUDED)) {
      expect(EXCLUDED_CLASSES).toContain(e.class);
      expect(e.reason.length).toBeGreaterThan(0);
      expect(table).toMatch(/^(public|private|identity)\.[a-z_]+$/);
    }
  });

  it('puts all of identity on the identity class', () => {
    for (const [table, e] of Object.entries(EXCLUDED)) if (table.startsWith('identity.')) expect(e.class).toBe('identity');
    expect(Object.keys(INCLUDED).filter((t) => t.startsWith('identity.'))).toEqual([]);
  });

  it('places each column of an included table exactly once', () => {
    for (const [table, t] of Object.entries(INCLUDED)) {
      const named = [...Object.keys(t.drop ?? {}), ...(t.user ?? []), ...(t.generated ?? [])];
      expect(new Set(named).size).toBe(named.length);
      for (const c of named) expect(['drop', 'user', 'generated']).toContain(columnKind(table, c));
    }
  });

  it('gives every drop a reason', () => {
    for (const t of Object.values(INCLUDED)) for (const reason of Object.values(t.drop ?? {})) expect(reason.length).toBeGreaterThan(0);
  });

  it('keeps the ledger sequence out and the balances derived', () => {
    expect(columnKind('public.ledger_entries', 'seq')).toBe('drop');
    expect(columnKind('public.ledger_entries', 'txid')).toBe('drop');
    expect(columnKind('public.ledger_entries', 'kind')).toBe('copy');
    expect(EXCLUDED['public.ledger_balances']?.class).toBe('derived');
    expect(EXCLUDED['public.ledger_counters']?.class).toBe('derived');
  });

  it('never includes the workspace keys, the secrets or a table of identity', () => {
    expect(neverIncludedProblems()).toEqual([]);
    expect(neverIncludedProblems([...Object.keys(INCLUDED), 'private.workspace_keys'])).toEqual(['table private.workspace_keys must never be on INCLUDED: it holds key material, secrets or identity']);
    expect(neverIncludedProblems(['identity.verifications'])).toHaveLength(1);
    expect(neverIncludedProblems(['identity.users', 'private.secrets'])).toHaveLength(2);
  });

  it('runs the never-included check inside catalogProblems', () => {
    const was = INCLUDED['private.workspace_keys'];
    INCLUDED['private.workspace_keys'] = {};
    try {
      expect(catalogProblems([])).toContain('table private.workspace_keys must never be on INCLUDED: it holds key material, secrets or identity');
    } finally {
      delete INCLUDED['private.workspace_keys'];
      if (was) INCLUDED['private.workspace_keys'] = was;
    }
  });

  it('keeps unsent notification deliveries out, with a reason', () => {
    const skip = INCLUDED['public.notification_deliveries']?.skipRows;
    expect(skip?.column).toBe('status');
    expect(skip?.in).toEqual(['queued', 'sending', 'retrying']);
    expect(skip?.reason.length).toBeGreaterThan(0);
    expect(catalogProblems([col('public.notification_deliveries', 'id')]).filter((p) => p.includes('skipRows'))).toEqual([
      'column public.notification_deliveries.status is listed (skipRows) but not in the catalog',
    ]);
  });

  it('reads every schema but the known non-platform ones', () => {
    for (const sql of [CATALOG_SQL, TRIGGERS_SQL]) {
      expect(sql).not.toContain("in ('public'");
      expect(sql).toContain("<> 'information_schema'");
      expect(sql).toContain("!~ '^pg_'");
    }
    for (const s of NON_PLATFORM_SCHEMAS) expect(CATALOG_SQL).toContain(`'${s}'`);
    expect(NON_PLATFORM_SCHEMAS).toContain('wb_stack');
    for (const s of ['public', 'private', 'identity']) expect(NON_PLATFORM_SCHEMAS).not.toContain(s);
  });

  it('fails for a table in a schema that is on no list', () => {
    expect(catalogProblems([col('analytics.events', 'id')]).filter((p) => p.includes('analytics'))).toEqual(['table analytics.events is on no list: add it to table-lists.ts']);
  });

  describe('catalogProblems', () => {
    const ok = [col('public.workspaces', 'id'), col('public.workspaces', 'name'), col('identity.users', 'id')];
    const only = (tables: string[]) => [...Object.keys(INCLUDED), ...Object.keys(EXCLUDED)].filter((t) => !tables.includes(t));

    it('names a table with a workspace_id on no list, and says which file to edit', () => {
      const p = catalogProblems([col('public.brand_new', 'workspace_id'), col('public.brand_new', 'id')]);
      expect(p).toContain('table public.brand_new has a workspace_id column and is on no list: add it to table-lists.ts (INCLUDED, or EXCLUDED with a class)');
    });
    it('names a table without a workspace_id on no list', () => {
      expect(catalogProblems([col('public.other_new', 'id')])).toContain('table public.other_new is on no list: add it to table-lists.ts');
    });
    it('fails a listed table that is not in the catalog', () => {
      const p = catalogProblems(ok);
      expect(p).toContain('table public.ledger_entries is listed but not in the catalog');
      expect(only(['public.workspaces', 'identity.users']).every((t) => p.includes(`table ${t} is listed but not in the catalog`))).toBe(true);
    });
    it('fails a listed column that the table does not have', () => {
      const p = catalogProblems([col('public.ledger_entries', 'id')]);
      expect(p).toContain('column public.ledger_entries.seq is listed (drop) but not in the catalog');
    });
    it('fails a generated column that is not listed as generated', () => {
      const p = catalogProblems([col('public.connectors', 'id'), col('public.connectors', 'has_secret', true), col('public.workspaces', 'drift_new', true)]);
      expect(p.some((x) => x.includes('public.connectors.has_secret is generated'))).toBe(false);
      expect(p.some((x) => x.includes('public.workspaces.drift_new is generated and not listed as generated'))).toBe(true);
    });
  });

  it('flags a generated column that is not generated in the catalog', () => {
    expect(catalogProblems([col('public.connectors', 'has_secret'), col('public.connectors', 'workspace_id')]).filter((p) => p.includes('has_secret'))).toEqual([
      'column public.connectors.has_secret is listed as generated but is not generated in the catalog',
    ]);
  });
  it('leaves dropped and generated columns out of the checksum', () => {
    expect(checksumSkip('public.ledger_entries')).toEqual(expect.arrayContaining(['seq', 'txid']));
    expect(checksumSkip('public.connectors')).toEqual(expect.arrayContaining(['secret_id', 'secret_name', 'has_secret']));
    expect(checksumSkip('public.ledger_manual_requests')).toEqual(expect.arrayContaining(['created_at', 'decided_at']));
  });
});

describe('[tenancy] the unsent-delivery statuses are read from the constraint', () => {
  it('reads the status list out of the definition postgres prints', () => {
    expect(unsentStatuses("CHECK (((status = ANY (ARRAY['queued'::text, 'sending'::text, 'retrying'::text])) = (message IS NOT NULL)))")).toEqual(['queued', 'sending', 'retrying']);
  });
  it('refuses a definition that names no status, with its code', () => {
    expect(() => unsentStatuses('CHECK ((message IS NULL))')).toThrow(expect.objectContaining({ code: 'constraint_unreadable' }));
  });
  it('drops `message` of a delivery as well as skipping the unsent rows', () => {
    expect(Object.keys(INCLUDED['public.notification_deliveries']!.drop ?? {})).toContain('message');
  });
});
