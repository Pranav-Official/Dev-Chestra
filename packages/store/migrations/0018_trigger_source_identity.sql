-- Trigger source identity: webhook and polling triggers are keyed by the
-- compound (project_id, source_binding_id, workflow_id) so two attached
-- sources shipping the same workflow id never share a trigger, dedupe claim
-- or delivery queue. NULL source_binding_id is the built-in project source
-- (every pre-existing row), which keeps bare-id behavior unchanged.
--
-- The armed bundle digest / execution revision / provenance snapshot are
-- recorded with the trigger so a delivery or probe runs the exact armed
-- assets (never the live source checkout) and so bundle garbage collection
-- can retain every digest an armed trigger references. Legacy rows keep
-- NULLs: they carry only definition bundles and run exactly as before.
--
-- Both tables are rebuilt because the (project_id, workflow_id) UNIQUE
-- constraint cannot become source-aware in place. Delivery/dedupe child
-- tables reference triggers by id and follow the rename; this migration
-- runs with foreign keys off (see migrate.ts) and is verified afterwards.

CREATE TABLE workflow_triggers_new (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  workflow_id TEXT NOT NULL,
  source_binding_id TEXT,
  armed INTEGER NOT NULL DEFAULT 0 CHECK (armed IN (0,1)),
  signing_secret TEXT NOT NULL,
  armed_revision TEXT,
  armed_snapshot_json TEXT,
  armed_snapshot_raw TEXT,
  armed_bundle_json TEXT,
  armed_bundle_digest TEXT,
  armed_execution_revision TEXT,
  armed_provenance_json TEXT,
  armed_at INTEGER,
  refresh_error TEXT,
  last_delivery_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
INSERT INTO workflow_triggers_new
  (id, project_id, workflow_id, source_binding_id, armed, signing_secret,
   armed_revision, armed_snapshot_json, armed_snapshot_raw, armed_bundle_json,
   armed_bundle_digest, armed_execution_revision, armed_provenance_json,
   armed_at, refresh_error, last_delivery_at, created_at, updated_at)
SELECT id, project_id, workflow_id, NULL, armed, signing_secret,
   armed_revision, armed_snapshot_json, armed_snapshot_raw, armed_bundle_json,
   NULL, NULL, NULL,
   armed_at, refresh_error, last_delivery_at, created_at, updated_at
  FROM workflow_triggers;
DROP TABLE workflow_triggers;
ALTER TABLE workflow_triggers_new RENAME TO workflow_triggers;
CREATE UNIQUE INDEX workflow_triggers_identity
  ON workflow_triggers(project_id, workflow_id, COALESCE(source_binding_id, ''));
CREATE INDEX workflow_triggers_binding
  ON workflow_triggers(project_id, source_binding_id, armed);

CREATE TABLE workflow_pollers_new (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  workflow_id TEXT NOT NULL,
  source_binding_id TEXT,
  armed INTEGER NOT NULL DEFAULT 0 CHECK (armed IN (0,1)),
  interval_seconds INTEGER,
  armed_revision TEXT,
  armed_snapshot_json TEXT,
  armed_snapshot_raw TEXT,
  armed_bundle_json TEXT,
  armed_bundle_digest TEXT,
  armed_execution_revision TEXT,
  armed_provenance_json TEXT,
  armed_at INTEGER,
  next_due_at INTEGER,
  last_tick_at INTEGER,
  last_outcome TEXT,
  last_run_id TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  refresh_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
INSERT INTO workflow_pollers_new
  (id, project_id, workflow_id, source_binding_id, armed, interval_seconds,
   armed_revision, armed_snapshot_json, armed_snapshot_raw, armed_bundle_json,
   armed_bundle_digest, armed_execution_revision, armed_provenance_json,
   armed_at, next_due_at, last_tick_at, last_outcome, last_run_id,
   consecutive_failures, last_error, refresh_error, created_at, updated_at)
SELECT id, project_id, workflow_id, NULL, armed, interval_seconds,
   armed_revision, armed_snapshot_json, armed_snapshot_raw, armed_bundle_json,
   NULL, NULL, NULL,
   armed_at, next_due_at, last_tick_at, last_outcome, last_run_id,
   consecutive_failures, last_error, refresh_error, created_at, updated_at
  FROM workflow_pollers;
DROP TABLE workflow_pollers;
ALTER TABLE workflow_pollers_new RENAME TO workflow_pollers;
CREATE UNIQUE INDEX workflow_pollers_identity
  ON workflow_pollers(project_id, workflow_id, COALESCE(source_binding_id, ''));
CREATE INDEX workflow_pollers_binding
  ON workflow_pollers(project_id, source_binding_id, armed);
CREATE INDEX workflow_pollers_due ON workflow_pollers(armed, next_due_at);
