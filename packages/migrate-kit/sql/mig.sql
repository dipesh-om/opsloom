-- The kit's own bookkeeping, in its own schema of the target database (`migrate init` applies this file). Applying it again to a schema it created is
-- harmless (every statement is IF NOT EXISTS, nothing is dropped or altered, nothing outside `mig` is touched), but it does not upgrade:
-- it assumes a fresh `mig` schema. A schema made by an earlier version of this file keeps its old tables; drop `mig` and apply again. It holds ids, hashes, counts and
-- codes only, never row values.

CREATE SCHEMA IF NOT EXISTS mig;

CREATE TABLE IF NOT EXISTS mig.run (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  mode        text NOT NULL,
  started_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  status      text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'succeeded', 'failed', 'aborted', 'stopped')),
  steps       text[] NOT NULL DEFAULT '{}'
);
-- at most one run is "running" at a time
CREATE UNIQUE INDEX IF NOT EXISTS run_one_running ON mig.run ((status = 'running')) WHERE status = 'running';

CREATE TABLE IF NOT EXISTS mig.checkpoint (
  run_id     uuid NOT NULL REFERENCES mig.run (id),
  step_id    text NOT NULL,
  watermark  jsonb NOT NULL,
  rows_done  bigint NOT NULL CHECK (rows_done >= 0),
  started_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (run_id, step_id)
);

-- the keyed hash of each row as last sent ('h2:' + 64 hex, HMAC-SHA256 under MIG_HASH_KEY), so an unchanged row is skipped on the next pass.
-- The column keeps its old name. A value an earlier kit version wrote (a 32-hex md5) is still read, never counts as unchanged, and is
-- overwritten by the keyed hash once the row is accepted again; the kit writes only 'h2:' values (checked in the control layer).
CREATE TABLE IF NOT EXISTS mig.rowhash (
  step_id   text NOT NULL,
  legacy_id text NOT NULL,
  md5       text NOT NULL,
  PRIMARY KEY (step_id, legacy_id)
);

-- a legacy id of a step that has no target row of its own and resolves to the row of another legacy id of the same step (a folded duplicate):
-- one line per alias id, written when the alias row is accepted and removed when it stops being declared. Ids only.
CREATE TABLE IF NOT EXISTS mig.idalias (
  step_id      text NOT NULL,
  alias_id     text NOT NULL,
  canonical_id text NOT NULL,
  PRIMARY KEY (step_id, alias_id),
  CHECK (alias_id <> canonical_id)
);
CREATE INDEX IF NOT EXISTS idalias_canonical ON mig.idalias (step_id, canonical_id);

-- rows the platform refused or the transform could not handle: recorded once per run (a later run records it again), resolved by a named person
CREATE TABLE IF NOT EXISTS mig.quarantine (
  run_id      uuid NOT NULL REFERENCES mig.run (id),
  step_id     text NOT NULL,
  legacy_id   text NOT NULL,
  code        text NOT NULL,
  first_seen  timestamptz NOT NULL DEFAULT now(),
  resolved_by text,
  PRIMARY KEY (run_id, step_id, legacy_id, code)
);

-- the file step: one line per legacy file, by content hash
CREATE TABLE IF NOT EXISTS mig.files (
  step_id     text NOT NULL,
  legacy_path text NOT NULL,
  sha256      text NOT NULL,
  size_bytes  bigint NOT NULL CHECK (size_bytes >= 0),
  target_id   text,
  uploaded_at timestamptz,
  PRIMARY KEY (step_id, legacy_path)
);

CREATE TABLE IF NOT EXISTS mig.recon (
  run_id   uuid NOT NULL REFERENCES mig.run (id),
  step_id  text NOT NULL,
  check_id text NOT NULL,
  expected text NOT NULL,
  actual   text NOT NULL,
  ok       boolean NOT NULL,
  PRIMARY KEY (run_id, step_id, check_id)
);
