import {
  type EventDraft,
  isRunWorkspaceBinding,
  type JsonObject,
  type Path,
  type RunId,
  type RunWorkspaceBinding,
} from "@devchestra/core";
import { appendEvents } from "./events.js";
import { getExecutionSettings } from "./execution-settings.js";
import { requireRun } from "./projection.js";
import { now, type Runtime } from "./runtime.js";
import type { CreateRunInput, CreateRunResult, RunRecord } from "./types.js";
import { fail, parseJson } from "./util.js";

const IDEMPOTENCY_TTL_MS = 10 * 60 * 1000;

interface StoredIdempotency {
  fingerprint: string;
  runId: RunId;
  runNumber: number;
  createdAt: number;
}

function idempotencyKey(projectId: string, key: string): string {
  return `idem:${JSON.stringify([projectId, key])}`;
}

function parseIdempotency(value: string): StoredIdempotency {
  const parsed = parseJson<StoredIdempotency>(value);
  if (
    typeof parsed.fingerprint !== "string" ||
    typeof parsed.runId !== "string" ||
    !Number.isSafeInteger(parsed.runNumber) ||
    !Number.isSafeInteger(parsed.createdAt)
  ) {
    fail("E_INTERNAL", "Stored idempotency metadata is corrupt");
  }
  return parsed;
}

/**
 * Read-only idempotency lookup. Must run in the same BEGIN IMMEDIATE
 * transaction as the run insert so the claim has no external atomicity gap.
 */
function checkIdempotency(runtime: Runtime, input: CreateRunInput): CreateRunResult | null {
  const claim = input.idempotency;
  if (claim === undefined) return null;
  if (typeof claim.key !== "string" || claim.key.length === 0 || claim.key.length > 512) {
    fail("E_VALIDATION", "idempotency.key must be a non-empty string of at most 512 characters");
  }
  if (
    typeof claim.fingerprint !== "string" ||
    claim.fingerprint.length === 0 ||
    claim.fingerprint.length > 512
  ) {
    fail("E_VALIDATION", "idempotency.fingerprint must be a non-empty string");
  }
  if (claim.scope !== undefined && claim.scope !== input.projectId) {
    fail("E_VALIDATION", "idempotency.scope must equal the run's projectId", {
      scope: claim.scope,
      projectId: input.projectId,
    });
  }
  const finding = runtime.secrets.scanString(claim.key, "$.idempotency.key");
  if (finding) {
    fail("E_VALIDATION", "idempotency.key contains a secret", {
      path: finding.path,
      source: finding.source,
      label: finding.label,
    });
  }

  const stored = runtime.db
    .prepare("SELECT value FROM kv WHERE key = ?")
    .get(idempotencyKey(input.projectId, claim.key)) as { value: string } | undefined;
  if (!stored) return null;

  const record = parseIdempotency(stored.value);
  const age = now(runtime) - record.createdAt;
  if (age > IDEMPOTENCY_TTL_MS) {
    // ponytail: expired claims are reclaimed lazily per key. Add a periodic
    // kv sweep only if idempotency key cardinality becomes a storage concern.
    runtime.db
      .prepare("DELETE FROM kv WHERE key = ?")
      .run(idempotencyKey(input.projectId, claim.key));
    return null;
  }
  if (record.fingerprint !== claim.fingerprint) {
    fail("E_CONFLICT", "This Idempotency-Key was already used with a different request", {
      scope: input.projectId,
      key: claim.key,
      existingRunId: record.runId,
    });
  }
  return { runId: record.runId, runNumber: record.runNumber, duplicate: true };
}

/** A non-null binding is validated; a malformed one never degrades to legacy. */
function workspaceFor(input: CreateRunInput): RunWorkspaceBinding | null {
  if (input.workspace === undefined) return null;
  if (!isRunWorkspaceBinding(input.workspace)) {
    fail("E_VALIDATION", "workspace must be a valid frozen run workspace binding");
  }
  return input.workspace;
}

function readWorkspace(raw: string | null): RunWorkspaceBinding | null {
  if (raw === null) return null;
  const value: unknown = parseJson(raw);
  if (!isRunWorkspaceBinding(value)) {
    fail("E_INTERNAL", "Stored run workspace binding is corrupt; refusing to run");
  }
  return value;
}

interface RunSourceColumns {
  sourceBindingId: string | null;
  workflowSourceId: string | null;
  workflowRelativePath: string | null;
  sourceAlias: string | null;
  sourceBundleDigest: string | null;
  sourceSnapshotId: string | null;
}

function sourceString(value: string | null | undefined, field: string, max = 512): string | null {
  if (value === undefined || value === null) return null;
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > max ||
    value.includes("\0")
  ) {
    fail("E_VALIDATION", `source.${field} must be a non-empty string of at most ${max} characters`);
  }
  return value;
}

/**
 * Validates caller-supplied source provenance. A present bindingId must name
 * an existing binding of this project (detached bindings stay readable for
 * history but are rejected for new runs by requiring them active here).
 */
function sourceFor(runtime: Runtime, input: CreateRunInput): RunSourceColumns {
  const source = input.source ?? {};
  const columns: RunSourceColumns = {
    sourceBindingId: sourceString(source.sourceBindingId, "sourceBindingId", 128),
    workflowSourceId: sourceString(source.workflowSourceId, "workflowSourceId", 128),
    workflowRelativePath: sourceString(source.workflowRelativePath, "workflowRelativePath", 1024),
    sourceAlias: sourceString(source.sourceAlias, "sourceAlias", 128),
    sourceBundleDigest: sourceString(source.bundleDigest, "bundleDigest", 512),
    sourceSnapshotId: sourceString(source.snapshotId, "snapshotId", 512),
  };
  if (columns.sourceBindingId !== null) {
    const binding = runtime.db
      .prepare(`SELECT project_id, detached_at FROM project_workflow_sources WHERE id = ?`)
      .get(columns.sourceBindingId) as
      | { project_id: string; detached_at: number | null }
      | undefined;
    if (binding === undefined || binding.project_id !== input.projectId) {
      fail("E_VALIDATION", "source.sourceBindingId does not belong to this project", {
        sourceBindingId: columns.sourceBindingId,
      });
    }
    // Detached bindings remain acceptable here: child runs of an already
    // accepted parent inherit provenance after a mid-run detach. New manual
    // starts are refused earlier, at source resolution.
    void binding.detached_at;
  }
  return columns;
}

/** Backpressure for manual and webhook runs; checked inside the caller's transaction. */
function assertQueueHasRoom(runtime: Runtime): void {
  const { maxQueueDepth } = getExecutionSettings(runtime);
  const row = runtime.db
    .prepare("SELECT COUNT(*) AS waiting FROM runs WHERE status = 'queued'")
    .get() as { waiting: number };
  if (row.waiting >= maxQueueDepth) {
    fail("E_QUEUE_FULL", `The execution queue is full (${maxQueueDepth} runs waiting)`, {
      limit: maxQueueDepth,
    });
  }
}

/**
 * Inserts a run. A queued run (`options.queued`) records only `run.created` and
 * waits for the engine to append `run.started` when it wins a slot. Otherwise
 * the run starts immediately, as child workflow runs do.
 */
export function createRun(
  runtime: Runtime,
  input: CreateRunInput,
  options: { queued?: boolean } = {},
): CreateRunResult {
  const duplicate = checkIdempotency(runtime, input);
  if (duplicate !== null) return duplicate;
  const workspace = workspaceFor(input);
  const source = sourceFor(runtime, input);
  const queued = options.queued === true;
  if (queued) assertQueueHasRoom(runtime);

  const budgetKeys = input.budgets ?? {};
  for (const key of Object.keys(budgetKeys)) {
    if (key !== "maxTokens") {
      fail("E_VALIDATION", `budgets.${key} is not supported; only maxTokens is accepted`);
    }
  }
  const finding =
    runtime.secrets.scanString(input.snapshotRaw, "$.snapshotRaw") ??
    runtime.secrets.scanValue(input.snapshot, "$.snapshot") ??
    runtime.secrets.scanValue(input.params ?? {}, "$.params") ??
    runtime.secrets.scanValue(input.budgets ?? {}, "$.budgets");
  if (finding) {
    fail("E_VALIDATION", "Workflow snapshot or run inputs contain a secret", {
      path: finding.path,
      source: finding.source,
      label: finding.label,
    });
  }
  const project = runtime.db
    .prepare("SELECT next_run_number FROM projects WHERE id = ? AND removed_at IS NULL")
    .get(input.projectId) as { next_run_number: number } | undefined;
  if (!project) fail("E_NOT_FOUND", `Project ${input.projectId} does not exist`);

  const runNumber = project.next_run_number;
  runtime.db
    .prepare("UPDATE projects SET next_run_number = ? WHERE id = ?")
    .run(runNumber + 1, input.projectId);

  const runId = runtime.idGen.runId() as RunId;
  const kind = input.kind ?? "run";
  runtime.db
    .prepare(
      `INSERT INTO runs
         (id, project_id, workflow_id, run_number, kind, status, workflow_hash,
          snapshot_json, snapshot_raw, params_json, budgets_json, base_sha,
          workspace_json, created_at, source_binding_id, workflow_source_id,
          workflow_relative_path, source_alias, source_bundle_digest, source_snapshot_id)
       VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      runId,
      input.projectId,
      input.workflowId,
      runNumber,
      kind,
      input.workflowHash,
      JSON.stringify(input.snapshot ?? null),
      input.snapshotRaw,
      JSON.stringify(input.params ?? {}),
      JSON.stringify(input.budgets ?? {}),
      input.baseSha ?? null,
      workspace === null ? null : JSON.stringify(workspace),
      now(runtime),
      source.sourceBindingId,
      source.workflowSourceId,
      source.workflowRelativePath,
      source.sourceAlias,
      source.sourceBundleDigest,
      source.sourceSnapshotId,
    );

  const created: EventDraft = {
    runId,
    path: "" as Path,
    type: "run.created",
    actor: "system",
    payload: {
      workflowId: input.workflowId,
      workflowHash: input.workflowHash,
      runNumber,
      params: (input.params ?? {}) as JsonObject,
      budgets: (input.budgets ?? {}) as JsonObject,
      ...(input.baseSha === undefined ? {} : { baseSha: input.baseSha }),
      ...(source.sourceBindingId === null
        ? {}
        : {
            sourceBindingId: source.sourceBindingId,
            workflowSourceId: source.workflowSourceId,
            workflowRelativePath: source.workflowRelativePath,
            sourceAlias: source.sourceAlias,
            sourceBundleDigest: source.sourceBundleDigest,
            sourceSnapshotId: source.sourceSnapshotId,
          }),
      kind,
    },
  };
  const started: EventDraft = {
    runId,
    path: "" as Path,
    type: "run.started",
    actor: "engine",
    payload: {},
  };
  appendEvents(runtime, runId, queued ? [created] : [created, started]);

  if (input.idempotency !== undefined) {
    const record: StoredIdempotency = {
      fingerprint: input.idempotency.fingerprint,
      runId,
      runNumber,
      createdAt: now(runtime),
    };
    runtime.db
      .prepare("INSERT INTO kv (key, value) VALUES (?, ?)")
      .run(idempotencyKey(input.projectId, input.idempotency.key), JSON.stringify(record));
  }
  return { runId, runNumber, duplicate: false };
}

export { requireRun };

/**
 * Hard-deletes one probe run and everything it owns. Every run-child table
 * references runs(id) ON DELETE CASCADE, so one DELETE removes executions,
 * events, outputs, approvals and views with it. Refuses non-probe runs: only
 * the polling scheduler purges, and it must never drop a real run.
 */
export function deleteProbeRun(runtime: Runtime, runId: RunId): void {
  const row = runtime.db.prepare("SELECT kind FROM runs WHERE id = ?").get(runId) as
    | { kind: string }
    | undefined;
  if (row === undefined) fail("E_NOT_FOUND", `Run ${runId} does not exist`);
  if (row.kind !== "poll_probe") {
    fail("E_CONFLICT", `Run ${runId} is not a probe run; refusing to delete it`);
  }
  runtime.db.prepare("DELETE FROM runs WHERE id = ?").run(runId);
}

/**
 * Keeps the newest `keep` probe runs of one workflow and deletes the rest.
 * Returns how many runs were removed.
 */
export function pruneProbeRuns(
  runtime: Runtime,
  projectId: string,
  workflowId: string,
  keep: number,
  sourceBindingId?: string | null,
): number {
  if (!Number.isSafeInteger(keep) || keep < 0) {
    fail("E_VALIDATION", "keep must be a non-negative safe integer");
  }
  const clause = sourceBindingClause(runtime, projectId, sourceBindingId, "");
  const params: unknown[] = [projectId, workflowId, ...clause.params];
  const result = runtime.db
    .prepare(
      `DELETE FROM runs WHERE id IN (
         SELECT id FROM runs
         WHERE project_id = ? AND workflow_id = ? AND kind = 'poll_probe' ${clause.sql}
         ORDER BY created_at DESC, id DESC
         LIMIT -1 OFFSET ?)`,
    )
    .run(...params, keep) as { changes: number };
  return result.changes;
}

/**
 * SQL condition (over `runs`, optionally aliased) for an optional binding
 * filter. Omitted binding = no condition (legacy all-bindings behavior).
 * Built-in spellings (null/""/"builtin") match legacy NULL-provenance rows
 * plus the project's built-in binding row, and never external rows.
 */
export function sourceBindingClause(
  runtime: Runtime,
  projectId: string,
  sourceBindingId: string | null | undefined,
  alias: string,
): { sql: string; params: unknown[] } {
  if (sourceBindingId === undefined) return { sql: "", params: [] };
  const column = `${alias}source_binding_id`;
  const row =
    projectId === ""
      ? undefined
      : (runtime.db
          .prepare(
            "SELECT id FROM project_workflow_sources WHERE project_id = ? AND kind = 'builtin' AND detached_at IS NULL",
          )
          .get(projectId) as { id: string } | undefined);
  const sentinel =
    sourceBindingId === null || sourceBindingId === "" || sourceBindingId === "builtin";
  if (sentinel || (row !== undefined && sourceBindingId === row.id)) {
    if (row === undefined) return { sql: `AND ${column} IS NULL`, params: [] };
    return {
      sql: `AND (${column} IS NULL OR ${column} = ?)`,
      params: [row.id],
    };
  }
  return { sql: `AND ${column} = ?`, params: [sourceBindingId] };
}

export function builtInBindingId(runtime: Runtime, projectId: string): string | null {
  const row = runtime.db
    .prepare("SELECT id FROM project_workflow_sources WHERE project_id = ? AND kind = 'builtin'")
    .get(projectId) as { id: string } | undefined;
  return row?.id ?? null;
}

interface RunRecordRow {
  archived_at: number | null;
  id: string;
  project_id: string;
  project_name: string;
  project_path: string;
  project_kind: "git" | "folder";
  workflow_id: string;
  source_binding_id: string | null;
  workflow_source_id: string | null;
  workflow_relative_path: string | null;
  source_alias: string | null;
  source_bundle_digest: string | null;
  source_snapshot_id: string | null;
  run_number: number;
  kind: "run" | "node_test" | "poll_probe";
  status: string;
  workflow_hash: string;
  snapshot_json: string;
  snapshot_raw: string;
  params_json: string;
  budgets_json: string;
  base_sha: string | null;
  workspace_json: string | null;
  created_at: number;
  started_at: number | null;
  ended_at: number | null;
  pause_reason: string | null;
  cost_usd: number;
  tokens: number;
  active_ms: number;
  paused_ms: number;
  supervisor_usd: number;
  result_json: string | null;
}

const RUN_SELECT = `SELECT r.id, r.project_id, p.name AS project_name, p.path AS project_path,
  p.kind AS project_kind, r.workflow_id, r.source_binding_id, r.workflow_source_id,
  r.workflow_relative_path, r.source_alias, r.source_bundle_digest, r.source_snapshot_id,
  r.run_number, r.kind, r.status, r.workflow_hash,
  r.snapshot_json, r.snapshot_raw, r.params_json, r.budgets_json, r.base_sha,
  r.workspace_json, r.created_at,
  r.started_at, r.ended_at, r.pause_reason, r.cost_usd, r.tokens, r.active_ms, r.paused_ms,
  r.supervisor_usd, r.result_json, r.archived_at
  FROM runs r JOIN projects p ON p.id = r.project_id`;

function mapRunRecord(row: RunRecordRow): RunRecord {
  return {
    archivedAt: row.archived_at,
    id: row.id as RunId,
    project: {
      id: row.project_id,
      name: row.project_name,
      path: row.project_path,
      kind: row.project_kind,
    },
    workflowId: row.workflow_id,
    sourceBindingId: row.source_binding_id,
    workflowSourceId: row.workflow_source_id,
    workflowRelativePath: row.workflow_relative_path,
    sourceAlias: row.source_alias,
    sourceBundleDigest: row.source_bundle_digest,
    sourceSnapshotId: row.source_snapshot_id,
    runNumber: row.run_number,
    kind: row.kind,
    status: row.status,
    workflowHash: row.workflow_hash,
    snapshot: parseJson(row.snapshot_json),
    snapshotRaw: row.snapshot_raw,
    params: parseJson(row.params_json),
    budgets: parseJson(row.budgets_json),
    baseSha: row.base_sha,
    workspace: readWorkspace(row.workspace_json),
    createdAt: row.created_at,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    pauseReason: row.pause_reason,
    costUsd: row.cost_usd,
    tokens: row.tokens,
    activeMs: row.active_ms,
    pausedMs: row.paused_ms,
    supervisorUsd: row.supervisor_usd,
    result: row.result_json === null ? null : parseJson(row.result_json),
  };
}

export function getRun(runtime: Runtime, runId: RunId): RunRecord | null {
  const row = runtime.db.prepare(`${RUN_SELECT} WHERE r.id = ?`).get(runId) as
    | RunRecordRow
    | undefined;
  return row ? mapRunRecord(row) : null;
}

/** Runs waiting for an execution slot, oldest first. Children never queue. */
export function listQueuedRuns(runtime: Runtime): RunRecord[] {
  const rows = runtime.db
    .prepare(
      `${RUN_SELECT}
       WHERE r.status = 'queued'
       ORDER BY r.created_at ASC, r.id ASC`,
    )
    .all() as RunRecordRow[];
  return rows.map(mapRunRecord);
}

export function listActiveRuns(runtime: Runtime): RunRecord[] {
  const rows = runtime.db
    .prepare(
      `${RUN_SELECT}
       WHERE r.status IN ('queued','running','paused','waiting_approval')
       ORDER BY r.created_at ASC`,
    )
    .all() as RunRecordRow[];
  return rows.map(mapRunRecord);
}
