// HYG-F4 (#34 leftovers): docs/reference/features/workspace-branding.md says the login lookup is index-backed. This is the EXPLAIN check the
// review asked for: each branch's predicate, as written in private.workspace_login_branding, can use its index.
import { adminSql, adminTx, closeAdminSql } from '../support/db';

class PlanText extends Error {
  constructor(readonly text: string) {
    super('plan');
  }
}

describe('[security] login branding lookup plan', () => {
  afterAll(async () => {
    await closeAdminSql();
  });

  /** The plan text of `q` with sequential scans discouraged, so a usable index shows up even on a small table. */
  const plan = (q: string, prep: string[] = []): Promise<string> =>
    adminTx(async (query) => {
      await query('set local enable_seqscan = off');
      for (const p of prep) await query(p);
      const rows = await query<{ 'QUERY PLAN': string }>(`explain ${q}`);
      throw new PlanText(rows.map((r) => r['QUERY PLAN']).join('\n')); // adminTx rolls back on a throw: the drop below never sticks
    }).then(
      () => '',
      (e: unknown) => {
        if (e instanceof PlanText) return e.text;
        throw e;
      },
    );

  // the predicates are copied from the function body; the first test pins that the body still says exactly this
  const HOST_Q = `select w.slug from public.workspaces w where w.status = 'active' and w.branding_host_verified and lower(w.settings #>> '{branding,host}') = lower('login.acme.example')`;
  const SLUG_Q = `select w.slug from public.workspaces w where w.status = 'active' and w.slug = 'acme'`;

  test('the function body still carries the predicates this check explains', async () => {
    const def = (await adminSql<{ d: string }>(`select pg_get_functiondef('private.workspace_login_branding(text, text)'::regprocedure) as d`))[0]!.d;
    expect(def).toContain(`w.branding_host_verified`);
    expect(def).toContain(`lower(w.settings #>> '{branding,host}') = lower(p_host)`);
    expect(def).toContain(`w.slug = p_slug`);
  });

  test('the host branch is served by workspaces_branding_host_key, the slug branch by workspaces_slug_key', async () => {
    const host = await plan(HOST_Q);
    expect(host).toContain('workspaces_branding_host_key');
    expect(host).toMatch(/Index Cond: \(lower\(/);
    expect(await plan(SLUG_Q)).toContain('workspaces_slug_key');
  });

  test('the check has teeth: without the host index the host branch is no longer a keyed lookup', async () => {
    const p = await plan(HOST_Q, ['drop index public.workspaces_branding_host_key']);
    expect(p).not.toContain('workspaces_branding_host_key');
    expect(p).not.toMatch(/Index Cond: \(lower\(/); // the recheck index may still be walked, but nothing looks the host up by key
  });
});
