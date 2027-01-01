// psql-style variables for files run through node-postgres: `\set name 'value'` then `:name` / `:'name'` in
// later lines. `preset` supplies variables from outside (the way `psql -v name=value` does).
export function expandPsql(sql, preset = {}) {
  const vars = { ...preset };
  const out = [];
  for (const line of sql.split('\n')) {
    const m = line.match(/^\\set\s+(\w+)\s+(.*)$/);
    if (m) {
      vars[m[1]] = m[2].trim().replace(/^'(.*)'$/, '$1');
      continue;
    }
    if (line.startsWith('\\')) continue; // other meta-commands are not supported; skip them
    out.push(
      line
        .replace(/:'(\w+)'/g, (s, n) => (n in vars ? `'${String(vars[n]).replace(/'/g, "''")}'` : s))
        .replace(/(^|[^:\w]):(\w+)/g, (s, pre, n) => (n in vars ? pre + vars[n] : s)),
    );
  }
  return out.join('\n');
}
