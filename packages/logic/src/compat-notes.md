# What changes compared with the old evaluator (`@wb/forms/logic` `evalLogic`)

This is the list behind the compatibility report (the logic compatibility report, internal), which a product
owner signs off. "Legacy mode" is the setting of the new rules engine that keeps today's forgiving behaviour: a missing
value counts as empty, a value that is not a number gives empty, dividing by zero gives empty, and `===` is as loose as
`==`. Every answer that can differ from the old engine is listed here. `src/eval/legacy-compat.test.ts` runs the 26
operators over a generated matrix (about 20,000 expressions) and every expression in `packages/forms/src/logic/cases.json`,
and fails on any difference that is not in items 1 and 2 below. It prints each item 1 case as `# float-only difference: ...`.

The report turns each item into one plain-language entry (what changes, a before/after example, why, who is affected, the
risk and the recommended action). Items 7 and 10 and the Inflow and money-rule sections contain open decisions; they are
collected after the numbered list.

1. **Tiny floating-point errors disappear (the one intended change, spec §4.2).** Computers store most decimals in binary,
   so `0.1 + 0.2` was `0.30000000000000004`; it is now `0.3`. `+ - * / % round min max` use exact decimals, and a result
   that only differed by this noise is accepted when both agree to 12 places. Division keeps 20 places, rounded half away
   from zero, and is then turned back into an ordinary number. The same holds for `%` with a fractional divisor: `1 % 0.1`
   was `0.09999999999999995` (noise), now exactly `0`. Risk: none.
2. **Negative zero never leaves.** The old `0 / -1` gave `-0`; the new value is `0`. Risk: none.
3. **Computed numbers print as plain digits.** `cat`, `in`, `==` and comparisons that turn a computed number into text use
   plain notation (`1000000000000000000000`) where the old evaluator wrote `1e+21` (and `0.0000001` instead of `1e-7`). A
   number that came from the data keeps its old text. Risk: low, and only for numbers beyond 21 digits or below 0.000001.
4. **Numbers written as text compare exactly.** `compare` orders two numerals digit by digit with no digit limit, where the
   old engine converted to floating point; so `"12345678901234567890" < "12345678901234567891"` was false and is true. A
   quotient keeps 20 places inside one evaluation, so `{"/": [1, 3]}` compared, joined with `cat`, or tested with `==`, `in`
   is `0.33333333333333333333` where the old value was `0.3333333333333333`; the value that leaves the evaluator is the
   same number. A quotient below 0.5e-20 is 0 (it was a tiny non-zero number). Risk: low.
5. **Range.** A numeral with more than 200 significant digits, or outside about 1e-400 to 1e600, gives the error `limit`
   and an empty value, where the old evaluator rounded it to a double. So do a sum of two values whose scales are more than
   400 apart (`1e300 + 1e-300`), a quotient whose 20-place result passes 200 digits (`1e300 / 3`) and a result past the
   double range (`1e300 * 1e300`, old `Infinity`, which JSON printed as null). Comparisons are not affected (item 4).
   Risk: none for real amounts.
6. **Unknown operators.** The old evaluator stopped with `Unsupported rule operator`; the new one gives the error
   `invalid_argument` with the same message and an empty value. Callers that checked operators first (`unknownLogicOps`)
   are unaffected. Risk: none.
7. **Field paths in legacy mode read a letter of a text and the length of a text or list (D1, applied 2026-10-02 to match
   spec §4.1 and Track T's parity cases data-07 to data-10).** `name.0`, `name.-1` and `items.length` now answer the value
   where the old forms `resolvePath` answered empty. An own key named `constructor`, `prototype` or `__proto__` (only ever
   data, for example from JSON.parse) is still read like any other own key in legacy mode; strict mode always resolves
   those three names to nothing. Inflow's filter `var` (`safeVar`) already read these paths, so Inflow filters are
   unaffected; a forms rule with such a path starts to answer a value instead of empty, and the report must list them.
8. **Results are rebuilt as plain objects.** Legacy mode keeps own record keys named `__proto__`, `constructor` and
   `prototype` as ordinary data (no prototype is ever set), as the old evaluator returned them; strict mode drops them from
   any value that leaves the evaluator. Risk: none.
9. **Safety limits (spec §11, both modes).** An expression over 5,000 nodes or nested deeper than 64 levels is refused before
   it runs (error `limit`, `limit: 'nodes' | 'depth'`, empty value); the old evaluator had no bound and threw `RangeError` on
   deep input. A run is also bounded by 100,000 operations (an operator call is one, a list operator adds one per element,
   `cat`, `substr`, `lower`, `upper`, `trim` add one per 128 characters they build and `merge` one per item it copies),
   lists of 10,000 items, texts of 100 KB and a 1 MB result: each stops the run with the error `limit` naming it. Only a JS
   stack overflow is the `depth` limit; other `RangeError`s are not. Risk: none for stored rules.
10. **Three-value `<` and `<=` ("between") work in both modes (D2, applied 2026-10-02 to match Track T's parity cases
    cmp-31 and cmp-34 and the superset rule of spec §4.1).** `{"<=": [a, x, b]}` means `a <= x <= b` (needed for rate
    slabs), as in json-logic-js, so Inflow filters keep their meaning. The old forms evaluator ignored the third value, so a
    stored form expression with a three-value `<` or `<=` can change; the report must flag them.
11. **New operators are not in the old allowlist.** `param find sum count coalesce abs floor ceil lower upper trim
    days_between add_days add_minutes local_date day_of_week week_start month_start` are errors in the old evaluator and
    values in the new one; stored expressions that use them cannot exist, so nothing changes. Risk: none.
12. **`{"var": "as_of"}`** (also `"$.as_of"`) reads the evaluation date when the data has no `as_of`; before, it was empty.
    Legacy mode with no evaluation date still answers empty; strict mode makes it `missing_input`. Risk: none.
13. **Deep data.** A value nested deeper than the JS stack allows (the data, not the expression) gives the error `limit`
    when it leaves the evaluator or is compared, where the old evaluator returned it as is. Risk: none.

## Decisions for the human (all four answered 2026-10-02)

The human answered D1 to D4 on 2026-10-02 (relayed by the coordinator). This is not approval of the report as a whole:
Task 66 (the `@wb/forms/logic` re-export) stays gated until the human approves the report as a whole.

- **D1, confirmed: stays ON** (item 7). Legacy mode keeps reading a letter of a text and the length of a text or list
  through a field path. Nothing to revert (`resolveLegacyPath` in `src/eval/paths.ts`).
- **D2, confirmed: stays ON** (item 10). A three-value `<` / `<=` means "between" in legacy mode. Nothing to revert (the
  `between` flag in `src/eval/ops-forms.ts`).
- **D3, round each line, then add** (spec §5.4; money rules, last section). Rule results are unchanged: `term-list.ts`
  rounds every line (half away from zero) and sums the rounded lines, and the Acme `invoice_due` rule has `round: 2`. Rounding
  the sum once differs only when an input has more than 2 decimals (two lines of
  `0.005`: once gives `0.01`, per line gives `0.02`).
- **D4, move Inflow filters to the forms rule language: decided, NOT yet executed.** Prerequisites, in order: (1) run the
  report on the real database with `--db` (owner: human / ops, for the database access); (2) rewrite every filter that
  would change (owner: Track R); only then move. Until then Inflow filters keep running on json-logic-js.

## Inflow filters: json-logic-js 2.0.5 versus legacy mode

Inflow filters run on json-logic-js today. Legacy mode gives the Inflow operators (`missing missing_some ?: filter map
reduce all none some merge`) their json-logic-js meaning, but every shared operator keeps the **forms** meaning, so an
Inflow filter moved to legacy mode can change wherever the two dialects differ. The report evaluates every stored Inflow
filter both ways. This is decision D4 (answered, pending). The known differences:

- `==` / `!=`: JS loose equality there (`"1.0" == 1`, `0 == ""`, `null == undefined` but `null != 0`), equality of text
  forms here (`"1.0" == 1` is false, `0 == ""` is false). `===` / `!==`: strict there, loose here.
- `< <= > >=`: JS coercion there (`"abc" < 1` is false, `null < 1` is true, numbers compare as doubles, `"10" > "9"` is
  false), numeric-or-text compare here (`null < 1` is false, `"10" > "9"` is true); a three-value `<` / `<=` is "between"
  in both (item 10).
- `+ * - / min max`: `parseFloat`/`Number` coercion there (`{"+": ["1a", 1]}` is 2, `/ 0` is Infinity, which counts as
  true), empty here.
- `in`: `indexOf` (strict equality) on a list there, loose equality here (`1 in ["1","2"]` is false there, true here).
  `cat`: `String(x)` there (`[1,2]` prints `1,2`), the JSON text here (`[1,2]`).
- `var` paths: item 7. `missing_some`: the needed count follows `Number()` for empty values (null and "" count as 0), as
  Inflow's `missing_some` does; other non-numbers are not a count.
