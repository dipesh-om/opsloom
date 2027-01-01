# Sourced by the live seed scripts after pg-env.sh (needs PSQL and PG_URL_NOPW). Cloud SQL's `postgres` is a cloudsqlsuperuser member, not a
# superuser: after the baseline it only holds ADMIN on wb_owner, which owns every table, schema and function the seed touches.
# `wb_seed_owner_mode` reads rolsuper for the login:
#   superuser: nothing changes (WB_SEED_OWNER_SQL and WB_SEED_OWNER_PRE stay empty, no grant, no trap);
#   otherwise: `grant wb_owner to session_user with set true, inherit false`, an EXIT trap that revokes it again (also on failure, on a
#   signal, and when the grant itself failed half way), and WB_SEED_OWNER_SQL / WB_SEED_OWNER_PRE (the `set local role` / `set role` text to
#   put in front of the SQL the script runs as that role).
# Nothing is printed except a warning when the final revoke fails; then the script exits 97 (its own code is kept when it was already failing),
# which runPg records as a grant that is still there. The wb_owner role is the migration role: the same one db.mjs baseline used.
WB_SEED_OWNER_SQL=""; WB_SEED_OWNER_PRE=""; WB_SEED_GRANTED=""

wb_seed_revoke() {
  _rc=$?
  trap - EXIT
  if [ -n "$WB_SEED_GRANTED" ]; then
    "$PSQL" "$PG_URL_NOPW" -X -q -v ON_ERROR_STOP=1 -c 'revoke wb_owner from session_user' >/dev/null 2>&1 \
      || { echo 'warning: could not revoke wb_owner from this login; run as that login: revoke wb_owner from session_user;  (the live seed notes, internal)' >&2
           [ "$_rc" -ne 0 ] || _rc=97; }
  fi
  exit "$_rc"
}

wb_seed_owner_mode() {
  local su
  su="$("$PSQL" "$PG_URL_NOPW" -X -At -v ON_ERROR_STOP=1 -c "select rolsuper from pg_roles where rolname = session_user")" || exit 1
  case "$su" in
    t) return 0;;
    f) ;;
    *) echo "seed: cannot tell whether the login is a superuser; not running" >&2; exit 1;;
  esac
  trap wb_seed_revoke EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  WB_SEED_GRANTED=1   # set before the statement: a grant that failed half way is revoked too
  "$PSQL" "$PG_URL_NOPW" -X -q -v ON_ERROR_STOP=1 -c 'grant wb_owner to session_user with set true, inherit false' >/dev/null
  WB_SEED_OWNER_SQL='set local role wb_owner;'
  WB_SEED_OWNER_PRE='set role wb_owner; '
}
