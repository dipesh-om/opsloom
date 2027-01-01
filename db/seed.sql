-- db/seed.sql: the rows a new database needs to start, and nothing else. Safe on live: no users, no passwords,
-- no secrets. The catalog (permission_catalog) is part of 0001_init.sql, so
-- there is currently nothing to add. Role passwords come from the environment at install (WB_*_PASSWORD, see
-- scripts/db.mjs), never from a file. Demo and test data is db/seed.dev.sql (local reset and CI only).
select 1;
