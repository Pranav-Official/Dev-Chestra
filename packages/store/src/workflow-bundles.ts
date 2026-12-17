import { now, type Runtime } from "./runtime.js";
import { fail } from "./util.js";

/**
 * Content-addressed frozen bundle registry for external workflow sources.
 * Filesystem publication/materialization lives in the server bundle service;
 * this file owns only the durable references GC and resume rely on.
 */

export interface WorkflowBundleRecord {
  digest: string;
  executionRevision: string;
  manifest: unknown;
  createdAt: number;
}

export interface PutWorkflowBundleInput {
  digest: string;
  executionRevision: string;
  manifest: unknown;
}

function checkedDigest(value: string, field: string): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 512 ||
    value.includes("\0")
  ) {
    fail("E_VALIDATION", `${field} must be a non-empty string of at most 512 characters`);
  }
  return value;
}

export function putWorkflowBundle(
  runtime: Runtime,
  input: PutWorkflowBundleInput,
): WorkflowBundleRecord {
  const digest = checkedDigest(input.digest, "digest");
  const executionRevision = checkedDigest(input.executionRevision, "executionRevision");
  const existing = runtime.db
    .prepare(
      "SELECT digest, execution_revision, manifest_json, created_at FROM workflow_source_bundles WHERE digest = ?",
    )
    .get(digest) as
    | { digest: string; execution_revision: string; manifest_json: string; created_at: number }
    | undefined;
  if (existing !== undefined) {
    // One captured source snapshot can back multiple root workflows; the
    // execution revision also covers the root definition hash, so it differs
    // per root while the content-addressed bundle digest stays the same.
    if (existing.execution_revision !== executionRevision) {
      runtime.db
        .prepare("UPDATE workflow_source_bundles SET execution_revision = ? WHERE digest = ?")
        .run(executionRevision, digest);
    }
    return {
      digest: existing.digest,
      executionRevision,
      manifest: JSON.parse(existing.manifest_json) as unknown,
      createdAt: existing.created_at,
    };
  }
  const createdAt = now(runtime);
  const manifestJson = JSON.stringify(input.manifest ?? null);
  runtime.db
    .prepare(
      "INSERT INTO workflow_source_bundles (digest, execution_revision, manifest_json, created_at) VALUES (?, ?, ?, ?)",
    )
    .run(digest, executionRevision, manifestJson, createdAt);
  return { digest, executionRevision, manifest: input.manifest ?? null, createdAt };
}

export function getWorkflowBundle(runtime: Runtime, digest: string): WorkflowBundleRecord | null {
  const row = runtime.db
    .prepare(
      "SELECT digest, execution_revision, manifest_json, created_at FROM workflow_source_bundles WHERE digest = ?",
    )
    .get(digest) as
    | { digest: string; execution_revision: string; manifest_json: string; created_at: number }
    | undefined;
  if (row === undefined) return null;
  return {
    digest: row.digest,
    executionRevision: row.execution_revision,
    manifest: JSON.parse(row.manifest_json) as unknown,
    createdAt: row.created_at,
  };
}

export function listWorkflowBundles(runtime: Runtime): WorkflowBundleRecord[] {
  const rows = runtime.db
    .prepare(
      "SELECT digest, execution_revision, manifest_json, created_at FROM workflow_source_bundles ORDER BY created_at ASC, digest ASC",
    )
    .all() as {
    digest: string;
    execution_revision: string;
    manifest_json: string;
    created_at: number;
  }[];
  return rows.map((row) => ({
    digest: row.digest,
    executionRevision: row.execution_revision,
    manifest: JSON.parse(row.manifest_json) as unknown,
    createdAt: row.created_at,
  }));
}

export function retainWorkflowBundle(
  runtime: Runtime,
  digest: string,
  ownerKind: string,
  ownerId: string,
): void {
  checkedDigest(digest, "digest");
  if (
    ownerKind.length === 0 ||
    ownerKind.length > 128 ||
    ownerId.length === 0 ||
    ownerId.length > 512
  ) {
    fail("E_VALIDATION", "bundle retention owner must be non-empty");
  }
  runtime.db
    .prepare(
      `INSERT INTO workflow_bundle_retentions (digest, owner_kind, owner_id, created_at)
       VALUES (?, ?, ?, ?) ON CONFLICT(digest, owner_kind, owner_id) DO NOTHING`,
    )
    .run(digest, ownerKind, ownerId, now(runtime));
}

export function releaseWorkflowBundle(
  runtime: Runtime,
  digest: string,
  ownerKind: string,
  ownerId: string,
): void {
  runtime.db
    .prepare(
      "DELETE FROM workflow_bundle_retentions WHERE digest = ? AND owner_kind = ? AND owner_id = ?",
    )
    .run(digest, ownerKind, ownerId);
}

/**
 * Digests that must never be garbage-collected: every bundle referenced by a
 * run's provenance (queued, paused, running or historical) plus every
 * explicit trigger/poller retention.
 */
export function referencedBundleDigests(runtime: Runtime): string[] {
  const runRows = runtime.db
    .prepare(
      "SELECT DISTINCT source_bundle_digest AS digest FROM runs WHERE source_bundle_digest IS NOT NULL",
    )
    .all() as { digest: string }[];
  const retentionRows = runtime.db
    .prepare("SELECT DISTINCT digest FROM workflow_bundle_retentions")
    .all() as { digest: string }[];
  const all = new Set<string>();
  for (const row of runRows) all.add(row.digest);
  for (const row of retentionRows) all.add(row.digest);
  return [...all].sort();
}

export function deleteWorkflowBundle(runtime: Runtime, digest: string): void {
  runtime.db.prepare("DELETE FROM workflow_source_bundles WHERE digest = ?").run(digest);
}
