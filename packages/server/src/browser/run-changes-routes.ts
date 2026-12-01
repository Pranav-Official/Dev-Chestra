import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { RunWorkspaceSelection } from "@devchestra/api";
import type { Hono } from "hono";
import { DevChestraError, errorBody } from "../errors.js";
import type { BrowserQueryPort } from "./ports.js";
import { inspectWorkspaceChanges, unavailableChanges } from "./run-changes.js";
import { assertProjectPathAllowed, canonicalExistingDirectory } from "./workflow.js";

const MAX_RECORD_BYTES = 16 * 1024;
const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

export interface RunChangesRouteDeps {
  store: BrowserQueryPort;
  dataDir: string;
  validate: (name: string, value: unknown) => void;
}

interface StoredWorkspaceRecord {
  dir?: string;
  baseSha?: string | null;
  base?: string | null;
  selection?: RunWorkspaceSelection;
}

function within(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function readJsonRecordSafe(root: string, file: string): StoredWorkspaceRecord | null {
  if (!within(root, file)) return null;
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(file);
  } catch {
    return null;
  }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_RECORD_BYTES) return null;
  let real: string;
  try {
    real = realpathSync.native(file);
  } catch {
    return null;
  }
  if (!within(root, real)) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(real, "utf8"));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as StoredWorkspaceRecord)
      : null;
  } catch {
    return null;
  }
}

function readRunDirRecords(
  canonicalDataDir: string,
  projectId: string,
  runId: string,
): {
  runDir: string;
  stored: StoredWorkspaceRecord | null;
  binding: StoredWorkspaceRecord | null;
} | null {
  if (!SAFE_SEGMENT_RE.test(projectId) || !SAFE_SEGMENT_RE.test(runId)) return null;
  const runDir = resolve(join(canonicalDataDir, "projects", projectId, "runs", runId));
  if (!within(canonicalDataDir, runDir)) return null;
  const stored = readJsonRecordSafe(canonicalDataDir, join(runDir, "run-workspace.json"));
  const binding = readJsonRecordSafe(canonicalDataDir, join(runDir, "project-worktree.json"));
  return { runDir, stored, binding };
}

function existingDirectory(target: string): string | null {
  if (typeof target !== "string" || target === "" || target.includes("\0") || !isAbsolute(target)) {
    return null;
  }
  try {
    const real = realpathSync.native(resolve(target));
    return statSync(real).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

function validateWorkspaceAccess(
  candidatePath: string,
  canonicalDataDir: string,
  runDir: string | null,
): { ok: true; dir: string } | { ok: false; reason: string } {
  const realDir = existingDirectory(candidatePath);
  if (realDir === null) {
    return { ok: false, reason: "Workspace directory does not exist on disk." };
  }
  // Managed run worktrees live inside <dataDir>/projects/<pid>/runs/<rid>/.
  if (runDir !== null && within(runDir, realDir)) {
    return { ok: true, dir: realDir };
  }
  try {
    const allowed = assertProjectPathAllowed(realDir, canonicalDataDir);
    return { ok: true, dir: allowed };
  } catch (error) {
    if (error instanceof DevChestraError && error.code === "E_NOT_FOUND") {
      return { ok: false, reason: "Workspace directory does not exist on disk." };
    }
    return { ok: false, reason: "Workspace path is outside the allowed directories." };
  }
}

export function mountRunChangesRoutes(app: Hono, deps: RunChangesRouteDeps): void {
  const canonicalDataDir = canonicalExistingDirectory(deps.dataDir, "Data directory");

  app.get("/api/runs/:rid/changes", async (c) => {
    const runId = c.req.param("rid");
    const run = await deps.store.getRun(runId);
    if (run === null) {
      return c.json(errorBody("E_NOT_FOUND", "Run not found."), 404);
    }

    const [workspaceLookup, detail, project] = await Promise.all([
      deps.store.getRunWorkspace ? deps.store.getRunWorkspace(runId) : Promise.resolve(null),
      deps.store.runDetail(runId),
      deps.store.getProject(run.projectId),
    ]);

    const diskRecords = readRunDirRecords(canonicalDataDir, run.projectId, runId);
    const stored = diskRecords?.stored ?? null;
    const binding = diskRecords?.binding ?? null;
    const runDir = diskRecords?.runDir ?? null;

    const selection: RunWorkspaceSelection | null =
      stored?.selection ?? workspaceLookup?.workspace?.selection ?? detail?.workspace ?? null;

    const baseCommit: string | null =
      (typeof stored?.baseSha === "string" ? stored.baseSha : null) ??
      (typeof binding?.base === "string" ? binding.base : null) ??
      workspaceLookup?.baseSha ??
      null;

    // Resolve the actual workspace directory for this run.
    let candidateDir: string | null = null;
    if (typeof stored?.dir === "string" && stored.dir !== "") {
      candidateDir = stored.dir;
    } else if (selection?.mode === "new-worktree") {
      if (typeof binding?.dir === "string" && binding.dir !== "") {
        candidateDir = binding.dir;
      } else if (runDir !== null) {
        const expectedWorktree = join(runDir, "worktree");
        if (existingDirectory(expectedWorktree) !== null) {
          candidateDir = expectedWorktree;
        } else {
          const response = unavailableChanges(
            "Run worktree has not been created yet or was cleaned up.",
          );
          deps.validate("RunChangesResponse", response);
          return c.json(response);
        }
      }
    } else if (selection?.mode === "existing-worktree") {
      candidateDir = selection.path;
    } else {
      // Check execution-level workspaceDir for legacy runs, then fall back to the project root.
      if (detail !== null) {
        for (const exec of Object.values(detail.view.executions)) {
          if (typeof exec.workspaceDir === "string" && exec.workspaceDir !== "") {
            candidateDir = exec.workspaceDir;
            break;
          }
        }
      }
      if (candidateDir === null) {
        candidateDir =
          workspaceLookup?.workspace?.projectRoot ??
          workspaceLookup?.projectPath ??
          project?.path ??
          null;
      }
    }

    if (candidateDir === null) {
      const response = unavailableChanges("This run does not have a workspace directory yet.");
      deps.validate("RunChangesResponse", response);
      return c.json(response);
    }

    const access = validateWorkspaceAccess(candidateDir, canonicalDataDir, runDir);
    if (!access.ok) {
      const response = unavailableChanges(access.reason);
      deps.validate("RunChangesResponse", response);
      return c.json(response);
    }

    const response = await inspectWorkspaceChanges(access.dir, { baseCommit });
    deps.validate("RunChangesResponse", response);
    return c.json(response);
  });
}
