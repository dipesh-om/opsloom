import { type CatalogColumn } from './catalog';
import { INCLUDED } from './table-lists';
import { CONNECTOR_JSON_PLAIN, CONNECTOR_PLAIN, KEY_CONTAINS, KEY_ENDS, KEY_EXACT, NOT_SECRET, SCRUBBED, connectorColumnProblems, scrubUrl, scrubRow, scrubSecrets, secretColumnProblems, secretLeaks } from './scrub';

const col = (table: string, column: string): CatalogColumn => ({ table, column, generated: false, type: 'text', fk: null });

describe('[security] scrubSecrets', () => {
  it('removes credential-like keys at any depth, in objects and in arrays', () => {
    expect(scrubSecrets({ a: 1, password: 'x', nested: { apiKey: 'k', ok: true, list: [{ accessToken: 't', n: 2 }] } })).toEqual({ a: 1, nested: { ok: true, list: [{ n: 2 }] } });
  });
  it('removes a {secret: NAME} reference, leaving no key behind', () => {
    expect(scrubSecrets({ tokenUrl: 'https://auth.example.test/token', clientId: { secret: 'client-1' }, scope: 'read' })).toEqual({ tokenUrl: 'https://auth.example.test/token', scope: 'read' });
  });
  it('keeps keys that only contain a secret-like word (tokenUrl, author)', () => {
    const v = { tokenUrl: 'https://auth.example.test/token', author: 'person-1', headerName: 'X-Trace' };
    expect(scrubSecrets(v)).toEqual(v);
  });
  it('turns a reference inside an array into null and a reference at the root into null', () => {
    expect(scrubSecrets([{ secret: 'a' }, 'b'])).toEqual([null, 'b']);
    expect(scrubSecrets({ secret: 'a' })).toBeNull();
  });
  it('returns scalars and null as they are and does not change its input', () => {
    const input = { password: 'x', n: 1 };
    expect(scrubSecrets(input)).toEqual({ n: 1 });
    expect(input).toEqual({ password: 'x', n: 1 });
    expect(scrubSecrets(null)).toBeNull();
    expect(scrubSecrets('text')).toBe('text');
  });
  it('refuses a value nested deeper than it will walk, rather than pass it through', () => {
    let v: unknown = { password: 'x' };
    for (let i = 0; i < 40; i++) v = { a: v };
    expect(() => scrubSecrets(v)).toThrow('too deep');
  });
});

// one assertion per row of the design spec's secrets table
describe('[security] the secrets table of the spec', () => {
  const dropped = (t: string) => Object.keys(INCLUDED[t]?.drop ?? {});
  it('blanks the connector secret reference and name, and scrubs its json', () => {
    expect(dropped('public.connectors')).toEqual(expect.arrayContaining(['secret_id', 'secret_name']));
    expect(SCRUBBED).toEqual(expect.arrayContaining([{ table: 'public.connectors', column: 'auth_config' }, { table: 'public.connectors', column: 'default_headers' }]));
  });
  it('blanks the inflow connection secret reference', () => {
    expect(dropped('public.inflow_connections')).toEqual(expect.arrayContaining(['secret_id', 'secret_name']));
  });
  it('blanks every payment connector secret reference and the expiries that go with them', () => {
    expect(dropped('public.payment_connectors')).toEqual(
      expect.arrayContaining(['webhook_secret_id', 'webhook_prev_secret_id', 'client_prev_secret_id', 'webhook_prev_expires_at', 'client_prev_expires_at']),
    );
  });
  it('blanks the webhook and signature hashes', () => {
    expect(dropped('public.inflow_syncs')).toContain('webhook_secret_hash');
    expect(dropped('public.invokers')).toContain('secret_hash');
  });
  it('keeps the email settings, invitations, host challenges, secrets, keys and identity off the move', async () => {
    const { EXCLUDED } = await import('./table-lists');
    for (const t of ['public.workspace_email_settings', 'public.workspace_invitations', 'public.workspace_host_challenges', 'private.secrets', 'public.config_secret_names', 'public.api_keys', 'public.api_key_signatures', 'identity.users']) {
      expect(INCLUDED[t]).toBeUndefined();
      expect(EXCLUDED[t]).toBeDefined();
    }
  });
});

describe('[security] scrubSecrets, more credential shapes', () => {
  it('removes key-like names and the value of a name/value credential pair', () => {
    expect(scrubSecrets({ accessKey: 'a', signingKey: 'b', hmacKey: 'c', ok: 1 })).toEqual({ ok: 1 });
    expect(scrubSecrets([{ name: 'Authorization', value: 'Bearer x' }, { name: 'X-Trace', value: '1' }])).toEqual([{ name: 'Authorization' }, { name: 'X-Trace', value: '1' }]);
  });
});

describe('[security] scrubRow and secretLeaks', () => {
  it('scrubs the json columns of a listed table and leaves other tables alone', () => {
    const row = { id: 'c1', auth_config: { clientId: { secret: 'x' }, scope: 'read' }, default_headers: { Authorization: 'x', 'X-Trace': '1' } };
    expect(scrubRow('public.connectors', row)).toEqual({ id: 'c1', auth_config: { scope: 'read' }, default_headers: { 'X-Trace': '1' } });
    expect(scrubRow('public.reports', { id: 'r1', definition: { password: 'x' } })).toEqual({ id: 'r1', definition: { password: 'x' } });
  });
  it('names a blanked column that still holds a value, and a scrubbed column that still holds a credential', () => {
    expect(secretLeaks('public.connectors', { secret_id: 'abc', secret_name: null, auth_config: { password: 'x' }, default_headers: {} })).toEqual([
      'public.connectors.secret_id',
      'public.connectors.auth_config',
    ]);
    expect(secretLeaks('public.connectors', { secret_id: null, auth_config: { scope: 'read' }, default_headers: {} })).toEqual([]);
  });
});

describe('[security] secretColumnProblems', () => {
  it('is empty for the lists as they are for a column that matches no pattern', () => {
    expect(secretColumnProblems([col('public.reports', 'name')])).toEqual([]);
  });
  it('names a secret-looking column that is neither blanked, scrubbed, on an excluded table nor a listed non-secret', () => {
    expect(secretColumnProblems([col('public.reports', 'access_token')])).toEqual([
      'column public.reports.access_token looks like a secret (see SECRET_NAME in scrub.ts) and is not dropped, scrubbed or on NOT_SECRET: drop it in table-lists.ts, or list it in scrub.ts with the reason',
    ]);
  });
  it.each(['signing_secret', 'webhook_key', 'jwt', 'password_salt', 'auth_config', 'access_key', 'wrapped_dek', 'login_pin', 'credentials'])('names the secret-looking column %s', (column) => {
    expect(secretColumnProblems([col('public.reports', column)])).toHaveLength(1);
  });
  it.each(['auth_type', 'author_id', 'keyword', 'pinned', 'key'])('does not name the ordinary column %s', (column) => {
    expect(secretColumnProblems([col('public.reports', column)])).toEqual([]);
  });
  it('accepts a dropped column, a scrubbed json column, a generated column and a listed non-secret', () => {
    expect(secretColumnProblems([col('public.connectors', 'secret_id'), col('public.connectors', 'auth_config'), col('public.connectors', 'has_secret'), col('public.rule_versions', 'content_hash')])).toEqual([]);
  });
  it('gives every non-secret a reason and lists only included tables', () => {
    for (const [key, reason] of Object.entries(NOT_SECRET)) {
      expect(reason.length).toBeGreaterThan(0);
      expect(INCLUDED[key.slice(0, key.lastIndexOf('.'))]).toBeDefined();
    }
  });
  it('ignores a table that is not included (excluded tables never leave)', () => {
    expect(secretColumnProblems([col('private.secrets', 'ciphertext_token'), col('public.api_keys', 'key_hash')])).toEqual([]);
  });
});

// one case per key word: taking a word off the list makes its case fail
describe('[security] scrubSecrets, every key word and shape', () => {
  const KEYS = [
    'clientSecret', 'api_key', 'apiKey', 'private_key', 'privateKey', 'passphrase', 'pass', 'password', 'passwd', 'pwd', 'auth', 'otp', 'nonce', 'ciphertext', 'accessKey', 'signing-key',
    'hmacKey', 'Authorization', 'credentials', 'sessionId', 'accessToken', 'refresh_token', 'bearer', 'sessionCookie', 'key',
  ];
  it.each(KEYS)('removes the key %s', (k) => {
    expect(scrubSecrets({ keep: 1, [k]: 'a-value' })).toEqual({ keep: 1 });
    expect(scrubSecrets({ nested: [{ [k]: 'a-value', n: 1 }] })).toEqual({ nested: [{ n: 1 }] });
  });
  it('has a case for every key word it lists', () => {
    const norm = KEYS.map((k) => k.toLowerCase().replace(/[^a-z0-9]/g, ''));
    for (const w of KEY_CONTAINS) expect(norm.some((n) => n.includes(w))).toBe(true);
    for (const w of KEY_ENDS) expect(norm.some((n) => n.endsWith(w))).toBe(true);
    for (const w of KEY_EXACT) expect(norm).toContain(w);
  });
  it('removes a key whose value is an auth header value or a provider key, whatever the key is called', () => {
    expect(scrubSecrets({ x: 'Basic dXNlcjpwYXNzd29yZA==', y: 'Bearer abcdefgh12345', z: 'sk_live_abc_def_123', w: 'ok' })).toEqual({ w: 'ok' });
    expect(scrubSecrets({ a: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln' })).toEqual({});
    expect(scrubSecrets({ a: '-----BEGIN RSA PRIVATE KEY-----\nabc' })).toEqual({});
  });
  it('turns a credential-shaped string in an array into null', () => {
    expect(scrubSecrets(['sk_live_abc_def_123', 'plain'])).toEqual([null, 'plain']);
  });
  it('blanks the value of a header tuple and of a {header, value} or {key, value} pair', () => {
    expect(scrubSecrets({ headers: [['Authorization', 'Bearer x'], ['X-Trace', '1']] })).toEqual({ headers: [['Authorization', null], ['X-Trace', '1']] });
    expect(scrubSecrets([{ header: 'X-Api-Key', value: 'abc' }, { header: 'Accept', value: 'json' }])).toEqual([{ header: 'X-Api-Key' }, { header: 'Accept', value: 'json' }]);
    expect(scrubSecrets([{ key: 'authorization', value: 'abc' }, { key: 'region', value: 'eu' }])).toEqual([{ key: 'authorization' }, { key: 'region', value: 'eu' }]);
    expect(scrubSecrets([{ headerName: 'Cookie', value: 'a=b' }])).toEqual([{ headerName: 'Cookie' }]);
  });
  it('keeps a header name that is not a credential, and plain words that only look close', () => {
    const v = { tokenUrl: 'https://auth.example.test/token', author: 'x', passage: 'y', keyboard: 'z', description: 'about auth' };
    expect(scrubSecrets(v)).toEqual(v);
  });
});

describe('[security] the connector tables fail closed', () => {
  const cols = (table: string, names: string[]): CatalogColumn[] => names.map((c) => col(table, c));
  const all = (): CatalogColumn[] => {
    const out: CatalogColumn[] = [];
    for (const [table, names] of Object.entries(CONNECTOR_PLAIN)) out.push(...cols(table, names));
    for (const s of SCRUBBED) if (CONNECTOR_PLAIN[s.table]) out.push({ ...col(s.table, s.column), type: 'jsonb' });
    for (const key of Object.keys(CONNECTOR_JSON_PLAIN)) out.push({ ...col(key.slice(0, key.lastIndexOf('.')), key.slice(key.lastIndexOf('.') + 1)), type: 'jsonb' });
    for (const [table, inc] of Object.entries(INCLUDED)) {
      if (!CONNECTOR_PLAIN[table]) continue;
      for (const c of [...Object.keys(inc.drop ?? {}), ...(inc.user ?? []), ...(inc.generated ?? [])]) out.push(col(table, c));
    }
    return out;
  };
  it('is empty when every column is placed', () => {
    expect(connectorColumnProblems(all())).toEqual([]);
  });
  it.each(['api_key', 'private_key', 'ciphertext', 'nonce', 'otp', 'auth', 'whatever_new'])('fails for a new text column %s on a connector table', (name) => {
    const p = connectorColumnProblems([...all(), col('public.connectors', name)]);
    expect(p).toHaveLength(1);
    expect(p[0]).toContain(`public.connectors.${name}`);
  });
  it('fails for a new json column on each connector table until it is scrubbed or given a reason', () => {
    for (const table of Object.keys(CONNECTOR_PLAIN)) {
      const p = connectorColumnProblems([...all(), { ...col(table, 'extra'), type: 'jsonb' }]);
      expect(p).toEqual([expect.stringContaining(`${table}.extra`)]);
    }
  });
  it('fails for an allow-listed column the catalog no longer has', () => {
    expect(connectorColumnProblems(all().filter((c) => c.column !== 'auth_type'))).toEqual([expect.stringContaining('public.connectors.auth_type')]);
  });
  it('covers every table with a blanked secret column: the connector tables, the operations, the syncs and the invokers', () => {
    expect(Object.keys(CONNECTOR_PLAIN).sort()).toEqual(['public.connector_operations', 'public.connectors', 'public.inflow_connections', 'public.inflow_syncs', 'public.invokers', 'public.payment_connectors', 'public.vendor_connectors']);
    const blanked = Object.entries(INCLUDED).filter(([, t]) => Object.keys(t.drop ?? {}).some((c) => /secret|hash/.test(c))).map(([n]) => n);
    for (const table of blanked) expect(CONNECTOR_PLAIN[table]).toBeDefined();
    for (const t of Object.keys(CONNECTOR_PLAIN)) expect(INCLUDED[t]).toBeDefined();
    for (const r of Object.values(CONNECTOR_JSON_PLAIN)) expect(r.length).toBeGreaterThan(0);
  });
  it('scrubs the operation headers, query and body', () => {
    for (const column of ['headers', 'query', 'body']) expect(SCRUBBED).toContainEqual({ table: 'public.connector_operations', column });
  });
});

describe('[security] secret-looking column names', () => {
  it.each(['api_key', 'private_key', 'client_secret', 'ciphertext', 'nonce', 'otp', 'pwd', 'passphrase', 'bearer_value', 'cookie'])('flags %s on an included table', (name) => {
    expect(secretColumnProblems([col('public.reports', name)])).toHaveLength(1);
  });
});

describe('[security] what the scrub reports', () => {
  it('counts the keys it removes and the values it nulls, and never what they were', () => {
    const counts = { removed: 0, nulled: 0 };
    scrubSecrets({ password: 'x', nested: { apiKey: 'k', link: { secret: 'S' }, hdr: ['Authorization', 'Bearer abcdefgh1234'], keep: 1 }, auth: 'Bearer abcdefgh1234' }, 0, counts);
    expect(counts).toEqual({ removed: 4, nulled: 1 });
  });
  it('counts nothing for a value that holds nothing', () => {
    const counts = { removed: 0, nulled: 0 };
    scrubSecrets({ a: 1, b: ['x'], c: { d: true } }, 0, counts);
    expect(counts).toEqual({ removed: 0, nulled: 0 });
  });
  it('takes the same row through scrubRow with the same counts', () => {
    const counts = { removed: 0, nulled: 0 };
    const row = scrubRow('public.connectors', { auth_config: { token: 't', scheme: 'bearer' }, default_headers: {}, base_url: 'https://a.test/x?api_key=1' }, counts);
    expect(row).toEqual({ auth_config: { scheme: 'bearer' }, default_headers: {}, base_url: 'https://a.test/x' });
    expect(counts).toEqual({ removed: 2, nulled: 0 });
  });
});

describe('[security] scrubUrl', () => {
  it('removes the user and password before the host', () => {
    const counts = { removed: 0, nulled: 0 };
    expect(scrubUrl('https://svc:hunter2@api.example.test/v1', counts)).toBe('https://api.example.test/v1');
    expect(counts.removed).toBe(1);
  });
  it('removes credential query parameters and credential-shaped values, keeps the others and the fragment', () => {
    expect(scrubUrl('https://a.test/p?page=2&api_key=abc&x=sk_live_abcdef123&access_token=t&q=a%20b#top')).toBe('https://a.test/p?page=2&q=a%20b#top');
  });
  it('keeps a url that holds nothing byte for byte, a bare question mark and templates included', () => {
    for (const u of ['https://a.test/v1', 'https://a.test/v1?page={{page}}&limit=10', 'https://a.test/v1/{{id}}', 'http://localhost:8080/x']) expect(scrubUrl(u)).toBe(u);
  });
  it('is idempotent', () => {
    const once = scrubUrl('https://u:p@a.test/x?token=1&b=2');
    expect(scrubUrl(once)).toBe(once);
  });
});
