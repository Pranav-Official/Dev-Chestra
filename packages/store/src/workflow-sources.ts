import { isWorkflowSourceAlias } from "@devchestra/core";
import { disarmPollersForBinding } from "./poll-triggers.js";
import { now, type Runtime } from "./runtime.js";
import type {
  AttachWorkflowSourceInput,
  ProjectWorkflowSourceBindingRecord,
  RegisterWorkflowSourceInput,
  RelinkWorkflowSourceInput,
  UpdateWorkflowSourceBindingInput,
  WorkflowSourceRecord,
} from "./types.js";
import { fail } from "./util.js";
import { disarmTriggersForBinding } from "./webhooks.js";

interface SourceRow {
  id: string;
  kind: "local-checkout";
  name: string | null;
  canonical_root: string;
  created_at: number;
  updated_at: number;
  removed_at: number | null;
}

interface BindingRow {
  id: string;
  project_id: string;
  source_id: string | null;
  kind: "builtin" | "local-checkout";
  alias: string | null;
  enabled: number;
  edit_mode: "editable" | "read-only";
  is_default: number;
  layout_revision: number;
  created_at: number;
  updated_at: number;
  detached_at: number | null;
}

const SOURCE_SELECT = `SELECT id, kind, name, canonical_root, created_at, updated_at, removed_at
  FROM workflow_sources`;
const BINDING_SELECT = `SELECT id, project_id, source_id, kind, alias, enabled, edit_mode,
    is_default, layout_revision, created_at, updated_at, detached_at
  FROM project_workflow_sources`;

function mapSource(row: SourceRow): WorkflowSourceRecord {
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    canonicalRoot: row.canonical_root,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    removedAt: row.removed_at,
  };
}

function mapBinding(row: BindingRow): ProjectWorkflowSourceBindingRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    sourceId: row.source_id,
    kind: row.kind,
    alias: row.alias,
    enabled: row.enabled !== 0,
    editMode: row.edit_mode,
    isDefault: row.is_default !== 0,
    layoutRevision: row.layout_revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    detachedAt: row.detached_at,
  };
}

function checkRoot(value: unknown, field: string): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 4096 ||
    value.includes("\0")
  ) {
    fail("E_VALIDATION", `${field} must be a non-empty path string`);
  }
  return value as string;
}

function checkId(value: unknown, field: string): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 128 ||
    value.includes("\0")
  ) {
    fail("E_VALIDATION", `${field} must be a non-empty string`);
  }
  return value as string;
}

function checkAlias(value: unknown): string {
  if (!isWorkflowSourceAlias(value)) {
    fail(
      "E_VALIDATION",
      "alias must match ^[a-z0-9][a-z0-9-]{0,62}$ and must not be the reserved built-in alias",
    );
  }
  return value;
}

function getSourceRow(runtime: Runtime, sourceId: string): SourceRow | null {
  const row = runtime.db.prepare(`${SOURCE_SELECT} WHERE id = ?`).get(sourceId) as
    | SourceRow
    | undefined;
  return row ?? null;
}

function getBindingRow(runtime: Runtime, bindingId: string): BindingRow | null {
  const row = runtime.db.prepare(`${BINDING_SELECT} WHERE id = ?`).get(bindingId) as
    | BindingRow
    | undefined;
  return row ?? null;
}

function requireProject(runtime: Runtime, projectId: string): void {
  const row = runtime.db.prepare("SELECT id FROM projects WHERE id = ?").get(projectId) as
    | { id: string }
    | undefined;
  if (row === undefined) fail("E_NOT_FOUND", `Project ${projectId} does not exist`);
}

/** Minted ids stay opaque and safe as URL query values and group-key prefixes. */
function mintSourceId(runtime: Runtime): string {
  return `wfs_${runtime.idGen.entryId()}`;
}

function mintBindingId(runtime: Runtime): string {
  return `wfsb_${runtime.idGen.entryId()}`;
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    ((error as { code?: unknown }).code === "SQLITE_CONSTRAINT_UNIQUE" ||
      /UNIQUE constraint failed/u.test(String((error as { message?: unknown }).message ?? "")))
  );
}

export function registerWorkflowSource(
  runtime: Runtime,
  input: RegisterWorkflowSourceInput,
): WorkflowSourceRecord {
  const canonicalRoot = checkRoot(input.canonicalRoot, "canonicalRoot");
  if (input.name !== undefined && input.name !== null) {
    if (typeof input.name !== "string" || input.name.length > 200 || input.name.includes("\0")) {
      fail("E_VALIDATION", "name must be a string of at most 200 characters");
    }
  }
  const ts = now(runtime);
  const active = runtime.db
    .prepare(`${SOURCE_SELECT} WHERE canonical_root = ? AND removed_at IS NULL`)
    .get(canonicalRoot) as SourceRow | undefined;
  if (active !== undefined) {
    if (input.name !== undefined && input.name !== null && input.name !== active.name) {
      runtime.db
        .prepare("UPDATE workflow_sources SET name = ?, updated_at = ? WHERE id = ?")
        .run(input.name, ts, active.id);
    }
    const updated = getSourceRow(runtime, active.id);
    if (updated === null) fail("E_INTERNAL", "Registered workflow source disappeared");
    return mapSource(updated);
  }
  // Revive a previously removed registration for the same root so the stable
  // source id (and historical provenance) survives remove + re-register.
  const removed = runtime.db
    .prepare(`${SOURCE_SELECT} WHERE canonical_root = ? ORDER BY created_at ASC LIMIT 1`)
    .get(canonicalRoot) as SourceRow | undefined;
  if (removed !== undefined) {
    runtime.db
      .prepare(
        `UPDATE workflow_sources SET removed_at = NULL, name = COALESCE(?, name), updated_at = ?
          WHERE id = ?`,
      )
      .run(input.name ?? null, ts, removed.id);
    const revived = getSourceRow(runtime, removed.id);
    if (revived === null) fail("E_INTERNAL", "Revived workflow source disappeared");
    return mapSource(revived);
  }
  const id = input.id === undefined ? mintSourceId(runtime) : checkId(input.id, "id");
  try {
    runtime.db
      .prepare(
        `INSERT INTO workflow_sources (id, kind, name, canonical_root, created_at, updated_at)
         VALUES (?, 'local-checkout', ?, ?, ?, ?)`,
      )
      .run(id, input.name ?? null, canonicalRoot, ts, ts);
  } catch (error) {
    if (isUniqueViolation(error)) {
      fail("E_CONFLICT", "A workflow source with this id or root already exists", {
        canonicalRoot,
      });
    }
    throw error;
  }
  const created = getSourceRow(runtime, id);
  if (created === null) fail("E_INTERNAL", "Registered workflow source disappeared");
  return mapSource(created);
}

export function listWorkflowSources(runtime: Runtime): WorkflowSourceRecord[] {
  const rows = runtime.db
    .prepare(`${SOURCE_SELECT} WHERE removed_at IS NULL ORDER BY created_at ASC, id ASC`)
    .all() as SourceRow[];
  return rows.map(mapSource);
}

export function getWorkflowSource(runtime: Runtime, sourceId: string): WorkflowSourceRecord | null {
  const row = getSourceRow(runtime, checkId(sourceId, "sourceId"));
  return row === null ? null : mapSource(row);
}

export function findWorkflowSourceByCanonicalRoot(
  runtime: Runtime,
  canonicalRoot: string,
): WorkflowSourceRecord | null {
  const row = runtime.db
    .prepare(`${SOURCE_SELECT} WHERE canonical_root = ? AND removed_at IS NULL`)
    .get(checkRoot(canonicalRoot, "canonicalRoot")) as SourceRow | undefined;
  return row === undefined ? null : mapSource(row);
}

/**
 * Root relocation preserves the stable source id and every binding. Filesystem
 * validation (realpath/existence) belongs to the server, as with projects.
 */
export function relinkWorkflowSource(
  runtime: Runtime,
  input: RelinkWorkflowSourceInput,
): WorkflowSourceRecord {
  const sourceId = checkId(input.sourceId, "sourceId");
  const canonicalRoot = checkRoot(input.canonicalRoot, "canonicalRoot");
  const existing = getSourceRow(runtime, sourceId);
  if (existing === null || existing.removed_at !== null) {
    fail("E_NOT_FOUND", `Workflow source ${sourceId} does not exist`);
  }
  const collision = runtime.db
    .prepare(
      "SELECT id FROM workflow_sources WHERE canonical_root = ? AND removed_at IS NULL AND id <> ?",
    )
    .get(canonicalRoot, sourceId) as { id: string } | undefined;
  if (collision) {
    fail("E_CONFLICT", `Path is already registered as workflow source ${collision.id}`, {
      canonicalRoot,
      otherSourceId: collision.id,
    });
  }
  const ts = now(runtime);
  runtime.db
    .prepare("UPDATE workflow_sources SET canonical_root = ?, updated_at = ? WHERE id = ?")
    .run(canonicalRoot, ts, sourceId);
  // Layout revisions on bindings move with the root so stale clients that
  // captured a binding revision observe the change.
  runtime.db
    .prepare(
      `UPDATE project_workflow_sources
          SET layout_revision = layout_revision + 1, updated_at = ?
        WHERE source_id = ? AND detached_at IS NULL`,
    )
    .run(ts, sourceId);
  const updated = getSourceRow(runtime, sourceId);
  if (updated === null) fail("E_INTERNAL", "Relinked workflow source disappeared");
  return mapSource(updated);
}

/** Soft-remove. Refuses while any active binding references the source. */
export function removeWorkflowSource(runtime: Runtime, sourceId: string): void {
  const id = checkId(sourceId, "sourceId");
  const existing = getSourceRow(runtime, id);
  if (existing === null || existing.removed_at !== null) {
    fail("E_NOT_FOUND", `Workflow source ${id} does not exist`);
  }
  const attached = runtime.db
    .prepare(
      "SELECT id FROM project_workflow_sources WHERE source_id = ? AND detached_at IS NULL LIMIT 1",
    )
    .get(id) as { id: string } | undefined;
  if (attached) {
    fail("E_CONFLICT", "Workflow source is still attached to a project; detach it first", {
      bindingId: attached.id,
    });
  }
  const ts = now(runtime);
  runtime.db
    .prepare("UPDATE workflow_sources SET removed_at = ?, updated_at = ? WHERE id = ?")
    .run(ts, ts, id);
}

export function attachWorkflowSource(
  runtime: Runtime,
  input: AttachWorkflowSourceInput,
): ProjectWorkflowSourceBindingRecord {
  const projectId = checkId(input.projectId, "projectId");
  const sourceId = checkId(input.sourceId, "sourceId");
  const alias = checkAlias(input.alias);
  if (
    input.editMode !== undefined &&
    input.editMode !== "editable" &&
    input.editMode !== "read-only"
  ) {
    fail("E_VALIDATION", "editMode must be 'editable' or 'read-only'");
  }
  if (input.enabled !== undefined && typeof input.enabled !== "boolean") {
    fail("E_VALIDATION", "enabled must be a boolean");
  }
  requireProject(runtime, projectId);
  const source = getSourceRow(runtime, sourceId);
  if (source === null || source.removed_at !== null) {
    fail("E_NOT_FOUND", `Workflow source ${sourceId} does not exist`);
  }
  const aliasTaken = runtime.db
    .prepare(
      `SELECT id FROM project_workflow_sources
        WHERE project_id = ? AND alias = ? AND detached_at IS NULL`,
    )
    .get(projectId, alias) as { id: string } | undefined;
  if (aliasTaken) {
    fail("E_CONFLICT", `Alias '${alias}' is already used in this project`, {
      bindingId: aliasTaken.id,
    });
  }
  const pairTaken = runtime.db
    .prepare(
      `SELECT id, alias FROM project_workflow_sources
        WHERE project_id = ? AND source_id = ? AND detached_at IS NULL`,
    )
    .get(projectId, sourceId) as { id: string; alias: string } | undefined;
  if (pairTaken) {
    fail("E_CONFLICT", `Source is already attached to this project as '${pairTaken.alias}'`, {
      bindingId: pairTaken.id,
      alias: pairTaken.alias,
    });
  }
  ensureBuiltInBindingRow(runtime, projectId);
  const id = mintBindingId(runtime);
  const ts = now(runtime);
  try {
    runtime.db
      .prepare(
        `INSERT INTO project_workflow_sources
           (id, project_id, source_id, kind, alias, enabled, edit_mode, is_default,
            layout_revision, created_at, updated_at)
         VALUES (?, ?, ?, 'local-checkout', ?, ?, ?, 0, 1, ?, ?)`,
      )
      .run(
        id,
        projectId,
        sourceId,
        alias,
        (input.enabled ?? true) ? 1 : 0,
        input.editMode ?? "editable",
        ts,
        ts,
      );
  } catch (error) {
    if (isUniqueViolation(error)) {
      fail("E_CONFLICT", "Alias or source is already attached to this project", {
        projectId,
        alias,
      });
    }
    throw error;
  }
  const created = getBindingRow(runtime, id);
  if (created === null) fail("E_INTERNAL", "Attached workflow source binding disappeared");
  return mapBinding(created);
}

export function getWorkflowSourceBinding(
  runtime: Runtime,
  bindingId: string,
): ProjectWorkflowSourceBindingRecord | null {
  const row = getBindingRow(runtime, checkId(bindingId, "bindingId"));
  return row === null ? null : mapBinding(row);
}

export function getActiveWorkflowSourceBinding(
  runtime: Runtime,
  projectId: string,
  bindingId: string,
): ProjectWorkflowSourceBindingRecord | null {
  const row = runtime.db
    .prepare(`${BINDING_SELECT} WHERE project_id = ? AND id = ? AND detached_at IS NULL`)
    .get(checkId(projectId, "projectId"), checkId(bindingId, "bindingId")) as
    | BindingRow
    | undefined;
  return row === undefined ? null : mapBinding(row);
}

export function getWorkflowSourceBindingByAlias(
  runtime: Runtime,
  projectId: string,
  alias: string,
): ProjectWorkflowSourceBindingRecord | null {
  const row = runtime.db
    .prepare(`${BINDING_SELECT} WHERE project_id = ? AND alias = ? AND detached_at IS NULL`)
    .get(checkId(projectId, "projectId"), checkAlias(alias)) as BindingRow | undefined;
  return row === undefined ? null : mapBinding(row);
}

export function listWorkflowSourceBindingsForProject(
  runtime: Runtime,
  projectId: string,
  options: { includeDetached?: boolean } = {},
): ProjectWorkflowSourceBindingRecord[] {
  checkId(projectId, "projectId");
  const rows = runtime.db
    .prepare(
      `${BINDING_SELECT} WHERE project_id = ?
        ${options.includeDetached === true ? "" : "AND detached_at IS NULL"}
        ORDER BY CASE WHEN kind = 'builtin' THEN 0 ELSE 1 END, created_at ASC, id ASC`,
    )
    .all(projectId) as BindingRow[];
  return rows.map(mapBinding);
}

export function listWorkflowSourceBindingsForSource(
  runtime: Runtime,
  sourceId: string,
  options: { includeDetached?: boolean } = {},
): ProjectWorkflowSourceBindingRecord[] {
  checkId(sourceId, "sourceId");
  const rows = runtime.db
    .prepare(
      `${BINDING_SELECT} WHERE source_id = ?
        ${options.includeDetached === true ? "" : "AND detached_at IS NULL"}
        ORDER BY created_at ASC, id ASC`,
    )
    .all(sourceId) as BindingRow[];
  return rows.map(mapBinding);
}

function ensureBuiltInBindingRow(runtime: Runtime, projectId: string): BindingRow {
  const existing = runtime.db
    .prepare(`${BINDING_SELECT} WHERE project_id = ? AND kind = 'builtin'`)
    .get(projectId) as BindingRow | undefined;
  if (existing !== undefined) return existing;
  const id = mintBindingId(runtime);
  const ts = now(runtime);
  try {
    runtime.db
      .prepare(
        `INSERT INTO project_workflow_sources
           (id, project_id, source_id, kind, alias, enabled, edit_mode, is_default,
            layout_revision, created_at, updated_at)
         VALUES (?, ?, NULL, 'builtin', NULL, 1, 'editable', 1, 1, ?, ?)`,
      )
      .run(id, projectId, ts, ts);
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    // A concurrent attach created it first (same transaction in practice).
    const raced = runtime.db
      .prepare(`${BINDING_SELECT} WHERE project_id = ? AND kind = 'builtin'`)
      .get(projectId) as BindingRow | undefined;
    if (raced !== undefined) return raced;
    throw error;
  }
  const created = getBindingRow(runtime, id);
  if (created === null) fail("E_INTERNAL", "Built-in workflow source binding disappeared");
  return created;
}

/**
 * The reserved built-in binding for a project: created on first use (project
 * registration backfills via `ensureProject`). Stable for the project's life.
 */
export function ensureBuiltInBinding(
  runtime: Runtime,
  projectId: string,
): ProjectWorkflowSourceBindingRecord {
  checkId(projectId, "projectId");
  requireProject(runtime, projectId);
  return mapBinding(ensureBuiltInBindingRow(runtime, projectId));
}

export function getBuiltInBindingRow(runtime: Runtime, projectId: string): BindingRow | null {
  const row = runtime.db
    .prepare(`${BINDING_SELECT} WHERE project_id = ? AND kind = 'builtin'`)
    .get(projectId) as BindingRow | undefined;
  return row ?? null;
}

export function updateWorkflowSourceBinding(
  runtime: Runtime,
  input: UpdateWorkflowSourceBindingInput,
): ProjectWorkflowSourceBindingRecord {
  const projectId = checkId(input.projectId, "projectId");
  const bindingId = checkId(input.bindingId, "bindingId");
  const existing = getBindingRow(runtime, bindingId);
  if (existing === null || existing.project_id !== projectId || existing.detached_at !== null) {
    fail("E_NOT_FOUND", `Workflow source binding ${bindingId} does not exist for this project`);
  }
  if (existing.kind === "builtin") {
    if (input.alias !== undefined) fail("E_CONFLICT", "The built-in binding has no alias");
    if (input.editMode !== undefined) {
      fail("E_CONFLICT", "The built-in binding is always editable");
    }
    if (input.enabled !== undefined) {
      fail("E_CONFLICT", "The built-in binding cannot be disabled");
    }
  }
  const alias = input.alias === undefined ? existing.alias : checkAlias(input.alias);
  if (
    input.editMode !== undefined &&
    input.editMode !== "editable" &&
    input.editMode !== "read-only"
  ) {
    fail("E_VALIDATION", "editMode must be 'editable' or 'read-only'");
  }
  if (input.enabled !== undefined && typeof input.enabled !== "boolean") {
    fail("E_VALIDATION", "enabled must be a boolean");
  }
  if (input.isDefault !== undefined && typeof input.isDefault !== "boolean") {
    fail("E_VALIDATION", "isDefault must be a boolean");
  }
  const currentlyDefault = existing.is_default !== 0;
  if (input.isDefault === false && currentlyDefault) {
    fail(
      "E_CONFLICT",
      "The default workflow source cannot be unset directly; set another binding as the default instead.",
      { bindingId },
    );
  }
  if (alias !== existing.alias) {
    const clash = runtime.db
      .prepare(
        `SELECT id FROM project_workflow_sources
          WHERE project_id = ? AND alias = ? AND detached_at IS NULL AND id <> ?`,
      )
      .get(projectId, alias, bindingId) as { id: string } | undefined;
    if (clash) {
      fail("E_CONFLICT", `Alias '${alias}' is already used in this project`, {
        bindingId: clash.id,
      });
    }
  }
  const ts = now(runtime);
  if (input.isDefault === true) {
    runtime.db
      .prepare(
        `UPDATE project_workflow_sources SET is_default = 0, updated_at = ?
          WHERE project_id = ? AND detached_at IS NULL AND id <> ?`,
      )
      .run(ts, projectId, bindingId);
  }
  runtime.db
    .prepare(
      `UPDATE project_workflow_sources
          SET alias = ?, enabled = ?, edit_mode = ?, is_default = ?,
              layout_revision = layout_revision + 1, updated_at = ?
        WHERE id = ?`,
    )
    .run(
      alias,
      (input.enabled ?? existing.enabled !== 0) ? 1 : 0,
      input.editMode ?? existing.edit_mode,
      (input.isDefault ?? existing.is_default !== 0) ? 1 : 0,
      ts,
      bindingId,
    );
  const updated = getBindingRow(runtime, bindingId);
  if (updated === null) fail("E_INTERNAL", "Updated workflow source binding disappeared");
  return mapBinding(updated);
}

/**
 * Detach soft-deletes the binding: new starts/resolution stop immediately,
 * historical run provenance and the stable binding id remain readable.
 * Re-attaching the same source mints a fresh binding id.
 */
export function detachWorkflowSourceBinding(
  runtime: Runtime,
  projectId: string,
  bindingId: string,
): ProjectWorkflowSourceBindingRecord {
  checkId(projectId, "projectId");
  checkId(bindingId, "bindingId");
  const existing = getBindingRow(runtime, bindingId);
  if (existing === null || existing.project_id !== projectId || existing.detached_at !== null) {
    fail("E_NOT_FOUND", `Workflow source binding ${bindingId} does not exist for this project`);
  }
  if (existing.kind === "builtin") {
    fail("E_CONFLICT", "The built-in workflow source cannot be detached");
  }
  const ts = now(runtime);
  // Detach disarms every webhook/poller of this binding and drops its armed
  // bundle retentions in the same transaction. Accepted runs keep their own
  // frozen bundle references and complete independently.
  disarmTriggersForBinding(runtime, projectId, bindingId);
  disarmPollersForBinding(runtime, projectId, bindingId);
  runtime.db
    .prepare(
      `UPDATE project_workflow_sources
          SET detached_at = ?, is_default = 0, layout_revision = layout_revision + 1, updated_at = ?
        WHERE id = ?`,
    )
    .run(ts, ts, bindingId);
  if (existing.is_default !== 0) {
    // Keep exactly one default destination: fall back to the built-in binding.
    ensureBuiltInBindingRow(runtime, projectId);
    runtime.db
      .prepare(
        `UPDATE project_workflow_sources SET is_default = 1, updated_at = ?
          WHERE project_id = ? AND kind = 'builtin' AND detached_at IS NULL`,
      )
      .run(ts, projectId);
  }
  const updated = getBindingRow(runtime, bindingId);
  if (updated === null) fail("E_INTERNAL", "Detached workflow source binding disappeared");
  return mapBinding(updated);
}
