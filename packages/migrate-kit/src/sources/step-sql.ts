// The SQL of a step that reads through `query.sql` (a join, a group by) instead of a plain table. It is repo code, not data, but it is still
// checked before it goes anywhere near a source, and the check fails closed: anything it cannot read with certainty is refused. The source
// session is read-only as well (the dialect's guard); this check is the second wall, and keeps a second statement out of the derived table.
//
// Accepted: one SELECT or WITH statement, with balanced parentheses, no comment, no placeholder, no call to a function that is not listed
// (see Functions below), and none of the forbidden words below outside a quoted string or a quoted name. The kit never puts a value into this text: the keyset predicate and the paging are bound parameters of the
// statement that wraps it, so fixed values are written as literals.
//
// Placeholders. `?` and `$n` are refused, and a `?` is refused even inside a quoted string or a quoted name: MySQL's driver substitutes the
// keyset values into the first `?` of the whole text, literal or not, so from the second page `REGEXP 'a?'` would become a broken statement.
// A regexp writes `{0,1}` instead of `?`.
//
// Backslashes. The check has no dialect (a step is validated before its source is known), and the two databases disagree about a backslash
// in a string: MySQL reads it as an escape, Postgres (standard strings) as a plain character. The only place that changes the meaning is
// where the string ends, so: inside a quoted run a backslash and the character after it are skipped as a pair (`\\` first, so `'a\\'`
// ends where both read it), and a backslash before the run's own quote is refused (MySQL reads an escaped quote, Postgres the end).
// A backslash outside a quoted run is refused, and so are Postgres escape strings (`E'...'`) and unicode escapes (`U&'...'`, `U&"..."`).
//
// Functions. A step may call only the functions of STEP_SQL_FUNCTIONS (an allowlist); any other call is refused (`function_not_allowed`),
// and so is any schema-qualified call (`s.f(...)`, `pg_catalog."lower"(...)`). A call is a bare or quoted name followed by `(`, matched
// case-insensitively after unquoting. The words of SYNTAX before `(` are SQL syntax, not calls (`IN (`, `OVER (`, `COLUMNS (`). A type name
// before `(` is a type, not a call, only as a cast or column type: after AS (`CAST(x AS DECIMAL(10, 2))`), after Postgres `::`, as the type
// argument of CONVERT(x, type(...)), or in a JSON_TABLE column list. A CTE column list (`WITH x (a, b) AS (...)`) is not a call either.
// The allowlist covers only the `name(` call syntax. Postgres field notation, `(x).name` or `(x)."name"`, also calls name(x), and a bare
// `.name` cannot be told from a column (`t.col`); that form is covered by the deny lists below and by the read-only source role and
// transaction. The deny lists stay as a second check: a forbidden name keeps its own code (`forbidden_keyword`). KEYWORDS are refused as
// bare words only (a column named `share` or `set` is quoted); FORBIDDEN_FUNCTIONS are refused as bare words and as every quoted name.
//
// Outside quotes, also refused: a character that is not ASCII (`non_ascii`), a name that starts with a digit such as `9lower` (`bad_name`;
// number literals such as 10, 10.5, 1e5 and 0x1F pass), and MySQL variables, any `@` or `:=` (`variable`; a Postgres `::` cast passes).

export type StepSqlCode = 'empty' | 'not_a_select' | 'multiple_statements' | 'comment' | 'placeholder' | 'backslash' | 'escape_string' | 'unbalanced' | 'unterminated' | 'forbidden_keyword' | 'function_not_allowed' | 'non_ascii' | 'bad_name' | 'variable';

export class StepSqlRefused extends Error {
  readonly code: StepSqlCode;
  constructor(code: StepSqlCode) {
    super(`the step sql is refused (${code})`); // the text of the sql is never repeated
    this.name = 'StepSqlRefused';
    this.code = code;
  }
}

/** Statements and clauses that write, lock, load files or change the session: refused as bare words only (a quoted name is not a keyword). */
const KEYWORDS = new Set([
  'insert', 'update', 'delete', 'merge', 'replace', 'upsert', 'drop', 'alter', 'create', 'truncate', 'rename', 'grant', 'revoke', 'call', 'do', 'copy', 'set', 'lock',
  'into', 'execute', 'exec', 'prepare', 'deallocate', 'handler', 'load', 'vacuum', 'analyze', 'reindex', 'cluster', 'comment', 'listen', 'notify', 'begin', 'commit', 'rollback',
  // FOR SHARE, FOR KEY SHARE, LOCK IN SHARE MODE. A column named just `share` is refused too, like one named `comment` or `set`: quote it
  // ("share" or `share`); a quoted name is not read as a word, and a longer name such as market_share is a different word.
  'share',
]);

/**
 * Functions with an effect beyond the read: refused as bare words in any position, and as every quoted name (double quotes or backquotes),
 * whether or not `(` follows, because Postgres reads field notation `(x).name` and `(x)."name"` as the call name(x).
 */
const FORBIDDEN_FUNCTIONS = new Set([
  'nextval', 'setval', 'currval', 'lastval', 'load_file',
  // large objects (create, write, open: each writes or holds server state)
  'lo_import', 'lo_export', 'lo_unlink', 'lo_creat', 'lo_create', 'lo_from_bytea', 'lo_put', 'lo_open', 'lo_close',
  'lowrite', 'loread', 'lo_truncate', 'lo_truncate64',
  'pg_import_system_collations', 'get_lock', 'release_lock', 'release_all_locks', 'sleep', 'benchmark',
  // sleeps and server files
  'pg_sleep', 'pg_sleep_for', 'pg_sleep_until', 'pg_read_file', 'pg_read_binary_file', 'pg_ls_dir', 'pg_stat_file', 'pg_ls_logdir', 'pg_ls_waldir', 'pg_ls_archive_statusdir',
  'pg_ls_tmpdir', 'pg_current_logfile', 'pg_file_write', 'pg_file_unlink', 'pg_file_rename',
  // a function that changes the session or runs a SQL string
  'set_config', 'current_setting', 'query_to_xml', 'query_to_xml_and_xmlschema', 'query_to_xmlschema', 'cursor_to_xml', 'cursor_to_xmlschema', 'table_to_xml', 'table_to_xml_and_xmlschema',
  'table_to_xmlschema', 'schema_to_xml', 'schema_to_xml_and_xmlschema', 'database_to_xml', 'database_to_xml_and_xmlschema',
  'dblink', 'dblink_exec', 'dblink_connect', 'dblink_connect_u', 'dblink_disconnect', 'dblink_send_query', 'dblink_get_result', 'dblink_open', 'dblink_fetch', 'dblink_close',
  'dblink_cancel_query', 'dblink_get_connections', 'dblink_is_busy', 'dblink_error_message', 'dblink_get_notify', 'dblink_get_pkey', 'dblink_build_sql_insert',
  'dblink_build_sql_update', 'dblink_build_sql_delete',
  // locks
  'pg_advisory_lock', 'pg_advisory_lock_shared', 'pg_advisory_xact_lock', 'pg_advisory_xact_lock_shared', 'pg_try_advisory_lock', 'pg_try_advisory_lock_shared',
  'pg_try_advisory_xact_lock', 'pg_try_advisory_xact_lock_shared', 'pg_advisory_unlock', 'pg_advisory_unlock_shared', 'pg_advisory_unlock_all',
  // signals, server control, replication and backups
  'pg_terminate_backend', 'pg_cancel_backend', 'pg_reload_conf', 'pg_notify', 'pg_rotate_logfile', 'pg_switch_wal', 'pg_create_restore_point', 'pg_log_backend_memory_contexts',
  'pg_logical_emit_message', 'pg_create_logical_replication_slot', 'pg_create_physical_replication_slot', 'pg_drop_replication_slot', 'pg_export_snapshot',
  'pg_wal_replay_pause', 'pg_wal_replay_resume', 'pg_promote', 'pg_start_backup', 'pg_stop_backup', 'pg_backup_start', 'pg_backup_stop',
  'source_pos_wait', 'master_pos_wait', 'wait_for_executed_gtid_set', 'master_gtid_wait',
  // a set-returning function, callable by field notation
  'unnest',
]);

/** Every forbidden bare word: the keywords and the functions. */
const FORBIDDEN: ReadonlySet<string> = new Set([...KEYWORDS, ...FORBIDDEN_FUNCTIONS]);

/**
 * The only functions step SQL may call (lower case; matched case-insensitively). Each one is a pure function, used by the real steps (MySQL
 * and Postgres): it reads its arguments and returns a value, and none reads a file, sleeps, locks, changes the session, signals another
 * session or runs SQL text. Adding a name needs a security review.
 */
export const STEP_SQL_FUNCTIONS: ReadonlySet<string> = new Set([
  // aggregates and window functions
  'count', 'sum', 'min', 'max', 'avg', 'group_concat', 'json_arrayagg', 'json_agg', 'row_number', 'lag',
  // conditionals
  'coalesce', 'nullif', 'if', 'ifnull', 'greatest', 'least', 'field',
  // conversions
  'cast', 'convert', 'convert_tz', 'conv', 'hex', 'unhex', 'date', 'date_add', 'date_format', 'timestampdiff', 'to_char',
  // strings
  'concat', 'concat_ws', 'char_length', 'length', 'lower', 'upper', 'trim', 'ltrim', 'rtrim', 'lpad', 'rpad', 'left', 'right', 'substr', 'substring',
  'replace', 'regexp_like', 'regexp_replace', 'sha1',
  // numbers
  'abs', 'round', 'truncate', 'floor', 'ceil', 'ceiling', 'mod',
  // json
  'json_length', 'json_object', 'json_quote', 'json_table', 'json_type', 'json_valid', 'json_build_object',
]);

/** Words that may stand before `(` and are SQL syntax or an operator, not a function call. */
const SYNTAX = new Set([
  'in', 'not', 'exists', 'any', 'some', 'all', 'and', 'or', 'xor', 'on', 'using', 'as', 'select', 'from', 'where', 'having', 'by', 'when', 'then', 'else',
  'case', 'end', 'union', 'intersect', 'except', 'join', 'values', 'with', 'recursive', 'distinct', 'over', 'columns', 'partition', 'order', 'group',
  'limit', 'offset', 'between', 'like', 'interval', 'regexp', 'rlike', 'materialized', 'is',
]);

/** Type names, accepted before `(` only as a cast or column type (see the top). */
const TYPES = new Set([
  'decimal', 'numeric', 'varchar', 'char', 'nchar', 'binary', 'varbinary', 'signed', 'unsigned', 'integer', 'int', 'bigint', 'date', 'datetime', 'time',
  'timestamp', 'float', 'double', 'text',
]);

const NAME = String.raw`(?:[A-Za-z_][A-Za-z0-9_$]*|"(?:[^"]|"")*"|\`(?:[^\`]|\`\`)*\`)`;
/** A CTE column list after its name: `(a, b) AS` */
const CTE_COLUMNS = new RegExp(String.raw`^\s*\(\s*${NAME}(?:\s*,\s*${NAME})*\s*\)\s*as\b`, 'i');

/** Returns the statement without its surrounding blanks, or throws `StepSqlRefused`. */
export function checkStepSql(sql: unknown): string {
  if (typeof sql !== 'string' || sql.trim() === '') throw new StepSqlRefused('empty');
  const text = sql.trim();
  let depth = 0;
  let first: string | undefined;
  let prev: string | undefined; // the word before, to read `CHARACTER SET`
  let prevTok: string | undefined; // the token before: a word in lower case, a quote mark or a punctuation mark, to read a call
  const owners: (string | undefined)[] = []; // per open parenthesis, the name before it (`convert`, `columns`, ...)
  let owner: string | undefined; // the name just read before a `(`
  let withList: number | undefined; // the depth of a WITH list, where `name (a, b) AS` is a CTE column list, not a call
  /** `name` (lower case, unquoted) stands before `(`: refused unless it is syntax, a cast type, a CTE column list or a listed function. */
  const checkCall = (name: string, quoted: boolean, after: number) => {
    owner = name;
    if (prevTok === '.') throw new StepSqlRefused('function_not_allowed'); // schema-qualified: never
    if (!quoted && SYNTAX.has(name)) return;
    if (withList === depth && (prevTok === 'with' || prevTok === 'recursive' || prevTok === ',') && CTE_COLUMNS.test(text.slice(after))) return;
    const parent = owners[owners.length - 1];
    if (!quoted && TYPES.has(name) && (prevTok === 'as' || prevTok === ':' || parent === 'columns' || (parent === 'convert' && prevTok === ','))) return;
    if (STEP_SQL_FUNCTIONS.has(name)) return;
    throw new StepSqlRefused('function_not_allowed');
  };
  for (let i = 0; i < text.length; ) {
    const c = text[i]!;
    if (c === "'" || c === '"' || c === '`') {
      // a quoted string or name: skipped whole; a doubled quote is an escaped quote, a backslash pair is skipped (see the top)
      let j = i + 1;
      for (;;) {
        if (j >= text.length) throw new StepSqlRefused('unterminated');
        if (text[j] === '\\') {
          if (text[j + 1] === c) throw new StepSqlRefused('backslash');
          j += 2;
        } else if (text[j] === c) {
          if (text[j + 1] === c) j += 2;
          else break;
        } else j++;
      }
      // A quoted name directly before `(` is a function call to both databases (`"pg_sleep"(1)`, `pg_catalog."set_config"(...)`,
      // `` `sleep`(0) ``), so it is read as a word: refused if it is a forbidden word or not a plain name, then checked against the allowlist
      // (never as syntax: a quoted word is not a keyword). The REPLACE and TRUNCATE exceptions do not apply to a quoted name. A CTE column
      // list (`WITH "x" (a, b) AS ...`) passes.
      // Any other quoted name is checked against the forbidden functions, `(` or not: Postgres reads `(x)."name"` as a call to name(x).
      // A `?` is refused inside quotes as well. mysql2 leaves a `?` inside quotes alone in a plain test, but refusing it anyway is the safe
      // rule: parity with Postgres `$n`, one rule for every driver, and no surprise from a driver that does substitute there.
      if (text.slice(i + 1, j).includes('?')) throw new StepSqlRefused('placeholder');
      const name = c === "'" ? '' : text.slice(i + 1, j).split(c + c).join(c);
      if (c !== "'" && FORBIDDEN_FUNCTIONS.has(name.toLowerCase())) throw new StepSqlRefused('forbidden_keyword');
      if (c !== "'" && /^\s*\(/.test(text.slice(j + 1))) {
        if (!/^[A-Za-z_][A-Za-z0-9_$]*$/.test(name) || FORBIDDEN.has(name.toLowerCase())) throw new StepSqlRefused('forbidden_keyword');
        checkCall(name.toLowerCase(), true, j + 1);
      }
      prevTok = c === "'" ? "'" : '"';
      i = j + 1;
      continue;
    }
    if (c === '\\') throw new StepSqlRefused('backslash');
    if (c > '\x7f') throw new StepSqlRefused('non_ascii'); // outside quotes only: a look-alike letter is not the name it resembles
    if (c === '@' || (c === ':' && text[i + 1] === '=')) throw new StepSqlRefused('variable'); // MySQL variables and assignment; `::` passes
    if (/[0-9]/.test(c)) {
      // a number literal (10, 10.5, .5, 1e5, 1.5e-3, 0x1F); a name character right after it is a name that starts with a digit
      const m = /^(?:0[xX][0-9A-Fa-f]+|[0-9]+(?:\.[0-9]*)?(?:[eE][+-]?[0-9]+)?)/.exec(text.slice(i))!;
      const j = i + m[0].length;
      if (/[A-Za-z0-9_$]/.test(text[j] ?? '')) throw new StepSqlRefused('bad_name');
      prevTok = '0';
      i = j;
      continue;
    }
    if (c === '#' || (c === '-' && text[i + 1] === '-') || (c === '/' && text[i + 1] === '*')) throw new StepSqlRefused('comment');
    if (c === ';') throw new StepSqlRefused('multiple_statements');
    if (c === '?' || (c === '$' && /[0-9$A-Za-z_]/.test(text[i + 1] ?? ''))) throw new StepSqlRefused('placeholder');
    if (c === '(') {
      depth++;
      owners.push(owner);
      owner = undefined;
    } else if (c === ')') {
      if (--depth < 0) throw new StepSqlRefused('unbalanced');
      owners.pop();
      if (withList !== undefined && depth < withList) withList = undefined;
    }
    if (/[A-Za-z_]/.test(c)) {
      let j = i + 1;
      while (j < text.length && /[A-Za-z0-9_$]/.test(text[j]!)) j++;
      const word = text.slice(i, j).toLowerCase();
      if ((word === 'e' && text[j] === "'") || (word === 'u' && text[j] === '&' && (text[j + 1] === "'" || text[j + 1] === '"'))) throw new StepSqlRefused('escape_string');
      if (word === 'with' && (first === undefined || prevTok === '(')) withList = depth; // a WITH that opens a statement, not WITH ROLLUP
      else if ((word === 'select' || word === 'values' || word === 'table') && withList === depth) withList = undefined; // the main statement
      if (first === undefined) first = word;
      // `set` only in CHARACTER SET (a cast or a column's charset); `replace` and `truncate` only as the REPLACE(...) and TRUNCATE(...)
      // functions (the statements are refused anyway unless first, and the first word must be SELECT or WITH)
      const allowed = (word === 'set' && prev === 'character') || ((word === 'replace' || word === 'truncate') && /^\s*\(/.test(text.slice(j)));
      if (FORBIDDEN.has(word) && !allowed) throw new StepSqlRefused('forbidden_keyword');
      if (/^\s*\(/.test(text.slice(j))) checkCall(word, false, j);
      prev = word;
      prevTok = word;
      i = j;
      continue;
    }
    if (!/\s/.test(c)) prevTok = c;
    i++;
  }
  if (depth !== 0) throw new StepSqlRefused('unbalanced');
  if (first !== 'select' && first !== 'with') throw new StepSqlRefused('not_a_select');
  return text;
}
