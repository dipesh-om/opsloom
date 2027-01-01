import { type AccessLevel, type TableMeta } from '@wb/types';
import { sql, type Expression, type SqlBool } from 'kysely';
import { isVisible } from './access-scope';
import { escapeLike } from './filter-compiler';
import { behaviourOf } from './column-behaviour';

// Search (spec §2.6, track-b Task 7). `search_text` is one trigram-indexed string concatenating EVERY searchable
// column of the row, so it can only serve a reader who sees all of them: a term that appears only in a column hidden
// for the reader would otherwise match (Review Focus 2). When any searchable column is hidden the search falls back to
// an OR of `ilike` over the visible searchable columns (each has its own trigram index; multi_select is matched on its
// joined elements, as the trigger joins them). Which types are searchable, and their shape, come from the column's descriptor
// (Rev 7 H10): no branching on column.type here.

/**
 * The predicate for search term `term` (already trimmed, 3..200 characters) over alias `r`. The term is a literal:
 * `%`, `_` and `\` are escaped and `escape '\'` is declared.
 */
export function searchWhere(meta: TableMeta, term: string, columns: Record<string, AccessLevel>): Expression<SqlBool> {
  const pattern = `%${escapeLike(term)}%`;
  const searchable = [...meta.columnsByKey.values()].filter((c) => !c.isSystem && !c.deletedAt && behaviourOf(c).storage.searchable);
  const shown = searchable.filter((c) => isVisible(columns, c.key));
  if (shown.length === searchable.length) return sql<SqlBool>`r.search_text ilike ${pattern} escape '\\'`;
  if (shown.length === 0) return sql<SqlBool>`false`;
  const ors = shown.map((c) => {
    const ref = sql.ref(`r.${c.physicalName}`);
    const text = behaviourOf(c).storage.shape === 'array' ? sql`array_to_string(${ref}, ' ')` : ref;
    return sql<SqlBool>`${text} ilike ${pattern} escape '\\'`;
  });
  return sql<SqlBool>`(${sql.join(ors, sql` or `)})`;
}
