# Sourced by the live seed scripts: splits DB_SUPERUSER_URL (postgresql://user:password@host:port/db) into PG_URL_NOPW (no
# password) and PGPASSWORD, so the password is not on a psql/pg_dump command line (visible in `ps`). The password is
# percent-decoded. A URL without a password is left alone (PGPASSWORD/pgpass then apply). Nothing is printed.
case "${DB_SUPERUSER_URL:-}" in
  *://*:*@*)
    _rest="${DB_SUPERUSER_URL#*://}"; _userinfo="${_rest%%@*}"; _hostpart="${_rest#*@}"
    _pw="${_userinfo#*:}"; _user="${_userinfo%%:*}"
    _pw="${_pw//\\/\\\\}"   # double backslashes so %b below only decodes the %XX escapes
    PGPASSWORD="$(printf '%b' "${_pw//%/\\x}")"; export PGPASSWORD
    PG_URL_NOPW="${DB_SUPERUSER_URL%%://*}://$_user@$_hostpart"
    unset _rest _userinfo _hostpart _pw _user;;
  *) PG_URL_NOPW="${DB_SUPERUSER_URL:-}";;
esac
# `uselibpqcompat` is node-postgres' own option (db.mjs and the server need it for sslmode=verify-ca): libpq/psql rejects it as an unknown URI parameter. Dropped here only.
PG_URL_NOPW="${PG_URL_NOPW/\?uselibpqcompat=true&/?}"; PG_URL_NOPW="${PG_URL_NOPW/&uselibpqcompat=true/}"; PG_URL_NOPW="${PG_URL_NOPW/\?uselibpqcompat=true/}"
export PG_URL_NOPW
