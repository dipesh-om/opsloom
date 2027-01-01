# SP-CB-10: native ledger entry types (refund)

Scope: generic platform ledger. Fictional data only. Interpretation note: the SaaS-parity register row was not readable from this worktree, so this takes the narrowest reading consistent with the code: **an entry's type must be a native, database-enforced `kind`, not a marker inside free-form `source` JSON.** The only type still carried that way is the refund.

## Today
`ledger_entries.kind` is `posting | transfer | reversal | opening | down_payment`. A refund is a `posting` whose `source.kind = 'refund'` (set by the internal poster only); `private.ledger_check_entry` reads `source ->> 'kind'` to skip the no-negative check. `down_payment` shows the target pattern: a real kind, a reserved key prefix enforced both ways, a database shape check.

## Decision
Add the kind `refund`, following the `down_payment` precedent exactly:

- **Kind.** `ledger_entries_kind_check` gains `refund`. `LEDGER_ENTRY_KINDS` (types) gains it, additively.
- **Who.** Only an in-process producer: `LedgerPoster.post({ kind: 'refund', internal: { refund: true } })`. `kind: 'refund'` without the internal flag is `ledger_kind_invalid`; the HTTP/manual path never reaches it (manual stays posting/transfer).
- **Key.** `refund:...` is reserved both ways (only a refund takes it, a refund must have it), in the poster and in `ledger_check_entry` (`ledger_refund_key`). `refundfail:` (the reversal key) does not start with `refund:`.
- **Shape (database).** A refund is live (never historical) and never a reversal; otherwise `ledger_refund_shape`.
- **No-negative exemption.** Derived from `kind = 'refund'`, not from `source`. Nothing else changes: still no exemption for reversals (a reversal of a refund is an ordinary reversal, as today).
- **Marker removed.** `source.kind = 'refund'` is no longer written; a caller-supplied `source.kind = 'refund'` stays refused (`ledger_source_reserved`) so the word keeps one meaning. The payments producer drops `kind` from its `source` and posts `kind: 'refund'`.
- **No data migration.** The v3 database is fresh; `0001_baseline.sql` is edited and re-canonicalised, no migration file.

## Not done
No workspace-defined entry types (a table of type keys with per-type rules). That is a larger, separate design; this change makes the built-in type set closed, explicit and enforced in the database, which any later extension builds on.

## Tests (failing first)
Integration `ledger_refund_kind.int-spec.ts`: refund kind lands with its key, exempt from no-negative; plain posting is not; kind/key reserved both ways (poster and raw database insert); never historical/reversal; `source.kind = 'refund'` still refused; kind refund without the internal flag refused; a refund replay returns the entry; reversal of a refund works and is not exempt. Unit: `ledger-post-input.spec.ts`. Existing payments refund suites assert `kind = 'refund'`.
