import type { RunId } from "@devchestra/core";
import { sourceBindingClause } from "./runs.js";
import { now, type Runtime } from "./runtime.js";
import { fail } from "./util.js";

const TERMINAL = "'succeeded','failed','rejected','cancelled'";

export function removeProject(runtime: Runtime, projectId: string): void {
  if (!runtime.db.prepare("SELECT id FROM projects WHERE id = ?").get(projectId)) {
    fail("E_NOT_FOUND", "Project not found.");
  }
  if (
    runtime.db
      .prepare(`SELECT id FROM runs WHERE project_id = ? AND status NOT IN (${TERMINAL}) LIMIT 1`)
      .get(projectId)
  ) {
    fail(
      "E_CONFLICT",
      "Cannot remove this project while runs are active. Finish or cancel all active runs first (including paused runs and approvals).",
    );
  }
  const ts = now(runtime);
  // Removing a product detaches its external workflow sources (armed triggers
  // are disarmed by the caller composition in the same transaction). The
  // built-in binding stays for possible re-registration of the same project.
  runtime.db
    .prepare(
      `UPDATE project_workflow_sources
          SET detached_at = COALESCE(detached_at, ?), is_default = 0, updated_at = ?
        WHERE project_id = ? AND kind = 'local-checkout' AND detached_at IS NULL`,
    )
    .run(ts, ts, projectId);
  // A re-registered project must still have exactly one default destination.
  runtime.db
    .prepare(
      `UPDATE project_workflow_sources SET is_default = 1, updated_at = ?
        WHERE project_id = ? AND kind = 'builtin' AND detached_at IS NULL`,
    )
    .run(ts, projectId);
  runtime.db
    .prepare("UPDATE projects SET removed_at = COALESCE(removed_at, ?) WHERE id = ?")
    .run(ts, projectId);
}

export function setRunArchived(runtime: Runtime, runId: RunId, archived: boolean): void {
  const run = runtime.db.prepare("SELECT status FROM runs WHERE id = ?").get(runId) as
    | { status: string }
    | undefined;
  if (!run) fail("E_NOT_FOUND", "Run not found.");
  if (archived && !["succeeded", "failed", "rejected", "cancelled"].includes(run.status)) {
    fail("E_CONFLICT", "Only completed runs can be archived. Active runs remain visible.");
  }
  runtime.db
    .prepare("UPDATE runs SET archived_at = ? WHERE id = ?")
    .run(archived ? now(runtime) : null, runId);
}

export function archiveWorkflowRuns(
  runtime: Runtime,
  projectId: string,
  workflowId: string,
  sourceBindingId?: string | null,
): void {
  // Omitted binding keeps legacy behavior (all bindings); an explicit
  // binding archives only that source's history for the workflow.
  const clause = sourceBindingClause(runtime, projectId, sourceBindingId, "");
  runtime.db
    .prepare(
      `UPDATE runs SET archived_at = ? WHERE project_id = ? AND workflow_id = ? AND archived_at IS NULL AND status IN (${TERMINAL}) ${clause.sql}`,
    )
    .run(now(runtime), projectId, workflowId, ...clause.params);
}
