import { catalogProblems, type CatalogColumn, type CatalogTrigger } from './catalog';
import { INCLUDED } from './table-lists';
import { TRIGGER_HANDLINGS, TRIGGERS } from './triggers';

const trg = (table: string, name: string): CatalogTrigger => ({ table, name });

describe('[tenancy] the trigger table', () => {
  it('gives every entry a known handling, a reason and included tables only, each table once per name', () => {
    const seen = new Set<string>();
    for (const t of TRIGGERS) {
      expect(TRIGGER_HANDLINGS).toContain(t.handling);
      expect(t.reason.length).toBeGreaterThan(0);
      expect(t.tables.length).toBeGreaterThan(0);
      for (const table of t.tables) {
        expect(INCLUDED[table]).toBeDefined();
        expect(seen.has(`${table}.${t.name}`)).toBe(false);
        seen.add(`${table}.${t.name}`);
      }
    }
  });
  it('names the triggers of the spec table', () => {
    const names = TRIGGERS.map((t) => t.name);
    for (const n of ['lock_published_graph', 'ledger_entry_before', 'lifecycle_guard', 'lifecycle_guard_insert', 'keep_workspace_id']) expect(names).toContain(n);
    expect(TRIGGERS.find((t) => t.name === 'lock_published_graph')?.handling).toBe('import_handles');
    expect(TRIGGERS.find((t) => t.name === 'ledger_entry_before')?.handling).toBe('rebuilds');
  });

  it('leaves the two times the manual-request guard rewrites out of that table\'s checksum', () => {
    expect(INCLUDED['public.ledger_manual_requests']?.noChecksum).toEqual(['created_at', 'decided_at']);
  });

  it('handles the rule version guard in the import: it refuses a draft of an archived rule for every login', () => {
    const e = TRIGGERS.find((t) => t.name === 'guard_rule_version');
    expect(e?.handling).toBe('import_handles');
    expect(e?.reason).toContain('archived_at');
  });

  it('names the columns lifecycle_guard watches', () => {
    const reason = TRIGGERS.find((t) => t.name === 'lifecycle_guard')?.reason ?? '';
    for (const c of ['status', 'status_reason', 'status_changed_at', 'status_changed_by', 'purge_after']) expect(reason).toContain(c);
  });

  describe('catalogProblems with triggers', () => {
    const columns: CatalogColumn[] = [];
    const only = (problems: string[]) => problems.filter((p) => p.startsWith('trigger '));
    const unlisted = (problems: string[]) => only(problems).filter((p) => p.includes('is on an included table'));
    it('fails for a trigger on an included table that is not listed, naming it', () => {
      expect(unlisted(catalogProblems(columns, [trg('public.reports', 'audit_everything')]))).toEqual([
        'trigger public.reports.audit_everything is on an included table and is not in triggers.ts: add it with the import\'s handling',
      ]);
    });
    it('fails for a listed trigger on a table where it is not listed', () => {
      expect(unlisted(catalogProblems(columns, [trg('public.reports', 'lock_published_graph')]))[0]).toContain('public.reports.lock_published_graph');
    });
    it('accepts a listed trigger, ignores a trigger of an excluded table, and flags a listed trigger the catalog no longer has', () => {
      const listed = TRIGGERS.flatMap((t) => t.tables.map((table) => trg(table, t.name)));
      expect(only(catalogProblems(columns, [...listed, trg('private.secrets', 'anything')]))).toEqual([]);
      expect(only(catalogProblems(columns, listed.slice(1)))).toEqual([`trigger ${listed[0]!.table}.${listed[0]!.name} is listed in triggers.ts but not in the catalog`]);
    });
  });
});
