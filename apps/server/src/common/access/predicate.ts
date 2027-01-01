// The one way to embed a SqlPredicate in a Kysely query (02-interfaces §3, C14). Track A owns this file per the
// interface decision, but A creates it as Task 12 (shared with K, B), which has not merged yet (A1/#17 only brought
// Tasks 1-6) — so there is no A version to take here. This is still K's own file, created early (03 "Track K notes");
// it will be a real add/add conflict, resolved by taking A's side, whenever A's Task 12 lands.
import { sql, type RawBuilder, type SqlBool } from 'kysely';
import type { SqlPredicate } from '@wb/types';

/** Same symbol as `ActorParam`'s brand (modules/access/scope/compile.ts); common/ does not import modules/. */
const ACTOR_PARAM_BRAND = Symbol.for('wb.access.actorParam');
const PLACEHOLDER = /\$(\d+)/g;

/** A parameter shape `bindActor`'s bound values (and hand-written `SqlPredicate.params`) legitimately take. */
function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date) && !Buffer.isBuffer(v);
}

/**
 * Renumbers the predicate's local `$1…$n` into a parenthesized Kysely raw fragment whose values are bound as query
 * parameters (never inlined). Throws on unbound `ActorParam` markers (call `bindActor` first) and on placeholders
 * without a parameter.
 *
 * Also throws on any other plain-object parameter: `SqlPredicate` is meant to be serialized only as `{sql, params}`
 * with scalar/array/Date values, never round-tripped through JSON with an `ActorParam` still inside — `JSON.parse`
 * would strip the class (and its brand getter), leaving a plain `{path: "..."}` object that silently reached the
 * database as an opaque value instead of throwing "call bindActor first". A plain object is never a value a correctly
 * bound predicate contains, so it is refused unconditionally, branded or not.
 */
export function predicateSql(pred: SqlPredicate): RawBuilder<SqlBool> {
  pred.params.forEach((p, i) => {
    if (!isPlainObject(p)) return;
    if ((p as Record<symbol, unknown>)[ACTOR_PARAM_BRAND] === true) {
      throw new Error(`predicateSql: parameter $${i + 1} is an unbound ActorParam (call bindActor first)`);
    }
    throw new Error(
      `predicateSql: parameter $${i + 1} is a plain object, not a value bindActor produces (looks like a JSON ` +
        `round-tripped ActorParam that lost its brand); call bindActor first or pass a scalar, array, Date or Buffer`,
    );
  });
  const pieces: RawBuilder<unknown>[] = [];
  let last = 0;
  for (const m of pred.sql.matchAll(PLACEHOLDER)) {
    const n = Number(m[1]);
    if (n < 1 || n > pred.params.length) throw new Error(`predicateSql: placeholder $${m[1]} has no parameter`);
    pieces.push(sql.raw(pred.sql.slice(last, m.index)), sql.val(pred.params[n - 1]));
    last = m.index + m[0].length;
  }
  pieces.push(sql.raw(pred.sql.slice(last)));
  return sql<SqlBool>`(${sql.join(pieces, sql.raw(''))})`;
}
