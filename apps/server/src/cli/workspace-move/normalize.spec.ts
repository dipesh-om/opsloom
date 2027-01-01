import { FORCED, forcedRow, isNormalized, normalizedRow } from './normalize';

describe('[tenancy] forced values of an imported row', () => {
  it('switches a connector, a sync and an invoker off and leaves the rest of the row as it is', () => {
    const row = '{"id":"a","enabled":true,"name":"x","config":{"b":1,"a":2}}';
    expect(forcedRow('public.connectors', row)).toEqual({ text: '{"id":"a","enabled":false,"name":"x","config":{"b":1,"a":2}}', changed: true });
    expect(forcedRow('public.inflow_syncs', row).changed).toBe(true);
    expect(forcedRow('public.invokers', row).changed).toBe(true);
  });
  it('clears the status of a connection and counts only the rows it changed', () => {
    expect(forcedRow('public.inflow_connections', '{"status":"ok"}')).toEqual({ text: '{"status":null}', changed: true });
    expect(forcedRow('public.inflow_connections', '{"status":null}').changed).toBe(false);
    expect(forcedRow('public.connectors', '{"enabled":false}')).toEqual({ text: '{"enabled":false}', changed: false });
  });
  it('does not touch another table', () => {
    expect(forcedRow('public.audit_log', '{"enabled":true}')).toEqual({ text: '{"enabled":true}', changed: false });
  });
  it('names only tables that talk to the outside world', () => {
    expect(Object.keys(FORCED).sort()).toEqual(['public.connectors', 'public.inflow_connections', 'public.inflow_syncs', 'public.invokers']);
  });
});

describe('[tenancy] set columns are compared as sets', () => {
  it('sorts and de-duplicates the editors of a rule version, whatever order a trigger wrote them in', () => {
    const a = normalizedRow('public.rule_versions', '{"id":"x","editors":["b","a","b"]}');
    const b = normalizedRow('public.rule_versions', '{"id":"x","editors":["a","b"]}');
    expect(a).toBe(b);
  });
  it('leaves every other table alone', () => {
    expect(normalizedRow('public.audit_log', '{"editors":["b","a"]}')).toBe('{"editors":["b","a"]}');
  });
});

describe('[tenancy] rows compared in a changed form', () => {
  it('names the tables whose checksum is therefore not the manifest\'s', () => {
    expect(isNormalized('public.rules')).toBe(false);
    expect(isNormalized('public.rules')).toBe(false);
  });
});
