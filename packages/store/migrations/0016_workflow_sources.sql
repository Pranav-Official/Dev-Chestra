-- External workflow sources: registry of local checkouts and their
-- per-project attachments (bindings). Project identity, workflow source
-- identity and execution workspace stay distinct. Runs carry nullable source
-- provenance snapshots so history survives detach/removal; legacy rows keep
-- NULL provenance and read as the built-in project source.

CREATE TABLE workflow_sources (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('local-checkout')),
  name TEXT,
  canonical_root TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  removed_at INTEGER
);
-- One active registration per canonical root; removed rows may coexist so a
-- re-registration can revive the same stable source id.
CREATE UNIQUE INDEX workflow_sources_root_active
  ON workflow_sources (canonical_root) WHERE removed_at IS NULL;

CREATE TABLE project_workflow_sources (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  source_id TEXT REFERENCES workflow_sources(id),
  kind TEXT NOT NULL CHECK (kind IN ('builtin', 'local-checkout')),
  alias TEXT,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  edit_mode TEXT NOT NULL DEFAULT 'editable' CHECK (edit_mode IN ('editable', 'read-only')),
  is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
  layout_revision INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  detached_at INTEGER,
  CHECK ((kind = 'builtin' AND source_id IS NULL AND alias IS NULL)
      OR (kind = 'local-checkout' AND source_id IS NOT NULL AND alias IS NOT NULL))
);
-- One built-in binding per project (even after detach attempts; built-ins
-- cannot detach, so detached_at stays NULL for them).
CREATE UNIQUE INDEX project_workflow_sources_one_builtin
  ON project_workflow_sources (project_id) WHERE kind = 'builtin';
-- Aliases are unique per project among active bindings.
CREATE UNIQUE INDEX project_workflow_sources_alias_active
  ON project_workflow_sources (project_id, alias)
  WHERE kind = 'local-checkout' AND detached_at IS NULL;
-- A source attaches to a project at most once while active.
CREATE UNIQUE INDEX project_workflow_sources_pair_active
  ON project_workflow_sources (project_id, source_id)
  WHERE kind = 'local-checkout' AND detached_at IS NULL;
-- Exactly one default destination per project among active bindings.
CREATE UNIQUE INDEX project_workflow_sources_one_default
  ON project_workflow_sources (project_id) WHERE is_default = 1 AND detached_at IS NULL;
CREATE INDEX project_workflow_sources_project
  ON project_workflow_sources (project_id, detached_at);
CREATE INDEX project_workflow_sources_source
  ON project_workflow_sources (source_id, detached_at);

ALTER TABLE runs ADD COLUMN source_binding_id TEXT;
ALTER TABLE runs ADD COLUMN workflow_source_id TEXT;
ALTER TABLE runs ADD COLUMN workflow_relative_path TEXT;
ALTER TABLE runs ADD COLUMN source_alias TEXT;
ALTER TABLE runs ADD COLUMN source_bundle_digest TEXT;
ALTER TABLE runs ADD COLUMN source_snapshot_id TEXT;
CREATE INDEX runs_by_project_source_workflow
  ON runs (project_id, source_binding_id, workflow_id, created_at DESC);
