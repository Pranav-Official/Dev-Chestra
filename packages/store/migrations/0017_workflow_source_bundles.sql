-- Frozen external-workflow execution bundles. A bundle is the
-- content-addressed snapshot of one source's declared bundlePaths (workflow
-- definitions plus scripts/resources/prompts) captured at run/arm time. The
-- digest covers every captured file's bytes and mode; the execution revision
-- additionally covers the root workflow hash and layout version, so a
-- script-only edit changes the revision while the workflow hash stays a
-- pure definition hash. Runs reference bundles through the provenance
-- columns added by 0016 (source_bundle_digest, source_snapshot_id holds the
-- execution revision); armed triggers retain bundles explicitly. GC deletes
-- only digests absent from both references.
CREATE TABLE IF NOT EXISTS workflow_source_bundles (
  digest TEXT PRIMARY KEY,
  execution_revision TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS workflow_bundle_retentions (
  digest TEXT NOT NULL,
  owner_kind TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (digest, owner_kind, owner_id)
);
CREATE INDEX IF NOT EXISTS workflow_bundle_retentions_owner
  ON workflow_bundle_retentions (owner_kind, owner_id);
