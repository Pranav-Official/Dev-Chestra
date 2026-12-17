import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { workflowSourceManifestSchema } from "@devchestra/api";
import {
  BUILT_IN_SOURCE_BINDING_ID,
  isBuiltInBindingId,
  SOURCE_MANIFEST_FILE,
  type WorkflowSourceEditMode,
  type WorkflowSourceManifest,
} from "@devchestra/core";
import type {
  ProjectWorkflowSourceBindingRecord,
  UpdateWorkflowSourceBindingInput,
  WorkflowSourceRecord,
  WorkflowSourcesApi,
} from "@devchestra/store";
import { canonicalExistingDirectory, isPathOverlap } from "../browser/workflow.js";
import { DevChestraError } from "../errors.js";
import { listManagedIds, sourcePaths } from "../workflows/io.js";
import { withProjectLock } from "../workflows/lock.js";
import type { WorkflowProject } from "../workflows/project.js";

export type WorkflowSourceRegistryPort = Pick<
  WorkflowSourcesApi,
  | "register"
  | "get"
  | "list"
  | "findByCanonicalRoot"
  | "relink"
  | "remove"
  | "attach"
  | "getBinding"
  | "getActiveBinding"
  | "getBindingByAlias"
  | "listBindingsForProject"
  | "listBindingsForSource"
  | "ensureBuiltInBinding"
  | "updateBinding"
  | "detach"
>;

export type WorkflowSourceHealth = "ok" | "missing" | "invalid-manifest" | "missing-workflows-dir";

export interface ManagedWorkflowSourceView {
  source: WorkflowSourceRecord;
  manifest: WorkflowSourceManifest | null;
  health: WorkflowSourceHealth;
  missing: boolean;
  /** POSIX workflows directory relative to the source root. */
  workflowsDir: string;
}

export interface ResolvedWorkflowSource {
  projectId: string;
  /** Null only for the no-registry built-in fallback. */
  bindingId: string | null;
  sourceId: string | null;
  kind: "builtin" | "local-checkout";
  alias: string | null;
  enabled: boolean;
  editMode: WorkflowSourceEditMode;
  isDefault: boolean;
  layoutRevision: number;
  /** Canonical source root (canonical project root for built-in). */
  root: string;
  /** Absolute workflows directory inside `root`. */
  workflowsDir: string;
  /** POSIX relative workflows directory, e.g. "workflows". */
  workflowsRelativeDir: string;
  manifest: WorkflowSourceManifest | null;
  bundlePaths: string[];
  editable: boolean;
  missing: boolean;
}

export interface WorkflowSourceDetachContext {
  binding: ProjectWorkflowSourceBindingRecord;
  resolved: ResolvedWorkflowSource;
  workflowIds: string[];
}

export interface WorkflowSourceServiceDeps {
  registry: WorkflowSourceRegistryPort;
  dataDir: string;
  now?: () => number;
  /**
   * Runs before a detach commits; throwing aborts the detach. The
   * webhook/polling composition disarms this binding's triggers here.
   */
  onDetachBinding?: (context: WorkflowSourceDetachContext) => Promise<void> | void;
}

const MAX_MANIFEST_BYTES = 256 * 1024;
const LEGACY_WORKFLOWS_DIR = ".devchestra/workflows";

function within(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function isDirectoryUnlinked(path: string): boolean {
  try {
    const stat = lstatSync(path);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Canonical local root for registration/relink: an existing absolute
 * directory (realpath), outside the DevChestra data directory. Registration
 * never executes source code.
 */
export function canonicalSourceRoot(path: string, dataDir: string): string {
  const root = canonicalExistingDirectory(path, "Workflow source path");
  const canonicalData = canonicalExistingDirectory(dataDir, "Data directory");
  if (isPathOverlap(root, canonicalData) !== null) {
    throw new DevChestraError(
      "E_FORBIDDEN",
      "A workflow source must not equal, contain or live inside the DevChestra data directory.",
    );
  }
  return root;
}

/**
 * Reads and strictly validates `<root>/devchestra-source.json`. Returns null
 * when no manifest exists (legacy `.devchestra/workflows` layout). Throws
 * E_VALIDATION/E_FORBIDDEN_PATH/E_PAYLOAD_TOO_LARGE on an invalid manifest.
 */
export function readSourceManifest(root: string): WorkflowSourceManifest | null {
  const manifestPath = join(root, SOURCE_MANIFEST_FILE);
  let fd: number;
  try {
    fd = openSync(manifestPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    if (code === "ELOOP") {
      throw new DevChestraError(
        "E_FORBIDDEN_PATH",
        "Source manifest must be a regular file, not a symlink.",
      );
    }
    throw error;
  }
  let text: string;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new DevChestraError(
        "E_FORBIDDEN_PATH",
        "Source manifest must be a regular file, not a symlink.",
      );
    }
    if (stat.nlink > 1) {
      throw new DevChestraError(
        "E_FORBIDDEN_PATH",
        "Source manifest must be a regular unlinked file, not a hard link.",
      );
    }
    if (stat.size > MAX_MANIFEST_BYTES) {
      throw new DevChestraError("E_PAYLOAD_TOO_LARGE", "Source manifest exceeds the size limit.");
    }
    const bytes = readFileSync(fd);
    if (bytes.length > MAX_MANIFEST_BYTES) {
      throw new DevChestraError("E_PAYLOAD_TOO_LARGE", "Source manifest exceeds the size limit.");
    }
    text = bytes.toString("utf8");
  } catch (error) {
    if (error instanceof DevChestraError) throw error;
    throw new DevChestraError("E_VALIDATION", "Source manifest could not be read.");
  } finally {
    closeSync(fd);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new DevChestraError("E_VALIDATION", "Source manifest is not valid JSON.");
  }
  const parsed = workflowSourceManifestSchema.safeParse(raw);
  if (!parsed.success) {
    throw new DevChestraError(
      "E_VALIDATION",
      "Source manifest is invalid: expected {version: 1, workflowsDir, bundlePaths} with clean relative paths.",
      { issues: parsed.error.issues.slice(0, 5).map((issue) => issue.message) },
    );
  }
  const manifest = parsed.data;
  if (
    new Set(manifest.bundlePaths.map((entry) => entry.toLowerCase())).size !==
    manifest.bundlePaths.length
  ) {
    throw new DevChestraError(
      "E_VALIDATION",
      "Source manifest bundlePaths must not contain duplicates.",
    );
  }
  // Every declared path must be contained and free of symlinked segments.
  // Existing intermediate directories and the workflowsDir itself must be
  // real directories; declared bundle paths may be files or directories.
  for (const entry of new Set([manifest.workflowsDir, ...manifest.bundlePaths])) {
    if (entry === ".") continue;
    const segments = entry.split("/");
    let current = root;
    for (const [index, segment] of segments.entries()) {
      current = join(current, segment);
      let segmentStat: ReturnType<typeof lstatSync>;
      try {
        segmentStat = lstatSync(current);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR") break;
        throw error;
      }
      if (segmentStat.isSymbolicLink()) {
        throw new DevChestraError(
          "E_FORBIDDEN_PATH",
          "Source manifest paths must not contain symlinked segments.",
        );
      }
      if (!within(root, current)) {
        throw new DevChestraError(
          "E_FORBIDDEN_PATH",
          "Source manifest paths must remain inside the source root.",
        );
      }
      if (index < segments.length - 1) {
        if (!segmentStat.isDirectory()) {
          throw new DevChestraError(
            "E_VALIDATION",
            `Source manifest path '${entry}' has a non-directory parent segment.`,
          );
        }
      } else if (entry === manifest.workflowsDir && !segmentStat.isDirectory()) {
        throw new DevChestraError(
          "E_VALIDATION",
          "Source manifest workflowsDir must be a directory.",
        );
      }
    }
  }
  return manifest;
}
export class WorkflowSourceService {
  readonly #registry: WorkflowSourceRegistryPort;
  readonly #dataDir: string;
  readonly #onDetachBinding: WorkflowSourceServiceDeps["onDetachBinding"];

  constructor(deps: WorkflowSourceServiceDeps) {
    this.#registry = deps.registry;
    this.#dataDir = deps.dataDir;
    this.#onDetachBinding = deps.onDetachBinding;
  }

  #view(source: WorkflowSourceRecord): ManagedWorkflowSourceView {
    const root = source.canonicalRoot;
    if (!isDirectoryUnlinked(root)) {
      return {
        source,
        manifest: null,
        health: "missing",
        missing: true,
        workflowsDir: LEGACY_WORKFLOWS_DIR,
      };
    }
    let manifest: WorkflowSourceManifest | null = null;
    try {
      manifest = readSourceManifest(root);
    } catch {
      return {
        source,
        manifest: null,
        health: "invalid-manifest",
        missing: false,
        workflowsDir: LEGACY_WORKFLOWS_DIR,
      };
    }
    const workflowsDir = manifest?.workflowsDir ?? LEGACY_WORKFLOWS_DIR;
    const workflowsAbs = join(root, ...workflowsDir.split("/"));
    let workflowsOk = false;
    try {
      workflowsOk =
        isDirectoryUnlinked(workflowsAbs) && within(root, realpathSync.native(workflowsAbs));
    } catch {
      workflowsOk = false;
    }
    return {
      source,
      manifest,
      health: workflowsOk ? "ok" : "missing-workflows-dir",
      missing: false,
      workflowsDir,
    };
  }

  registerLocalSource(input: { path: string; name?: string }): ManagedWorkflowSourceView {
    const root = canonicalSourceRoot(input.path, this.#dataDir);
    // Validate the manifest before persisting anything: an invalid layout is
    // an actionable registration error, never a stored half-state.
    readSourceManifest(root);
    const existing = this.#registry.findByCanonicalRoot(root);
    const source = this.#registry.register({
      canonicalRoot: root,
      name: input.name ?? existing?.name ?? basename(root),
    });
    return this.#view(source);
  }

  listSources(): ManagedWorkflowSourceView[] {
    return this.#registry.list().map((source) => this.#view(source));
  }

  getSource(sourceId: string): ManagedWorkflowSourceView {
    const source = this.#registry.get(sourceId);
    if (source === null || source.removedAt !== null) {
      throw new DevChestraError("E_NOT_FOUND", "Workflow source not found.");
    }
    return this.#view(source);
  }

  relinkSource(sourceId: string, path: string): ManagedWorkflowSourceView {
    const root = canonicalSourceRoot(path, this.#dataDir);
    readSourceManifest(root);
    const source = this.#registry.relink({ sourceId, canonicalRoot: root });
    return this.#view(source);
  }

  removeSource(sourceId: string): void {
    this.#registry.remove(sourceId);
  }

  attachToProject(
    project: WorkflowProject,
    input: {
      sourceId: string;
      alias: string;
      editMode?: WorkflowSourceEditMode;
      enabled?: boolean;
    },
  ): ProjectWorkflowSourceBindingRecord {
    const source = this.#registry.get(input.sourceId);
    if (source === null || source.removedAt !== null) {
      throw new DevChestraError("E_NOT_FOUND", "Workflow source not found.");
    }
    // Fail fast on a broken manifest instead of attaching an unusable source.
    if (isDirectoryUnlinked(source.canonicalRoot)) readSourceManifest(source.canonicalRoot);
    return this.#registry.attach({
      projectId: project.id,
      sourceId: input.sourceId,
      alias: input.alias,
      ...(input.editMode === undefined ? {} : { editMode: input.editMode }),
      ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
    });
  }

  registerAndAttachToProject(
    project: WorkflowProject,
    input: {
      path: string;
      name?: string;
      alias: string;
      editMode?: WorkflowSourceEditMode;
      enabled?: boolean;
    },
  ): { source: ManagedWorkflowSourceView; binding: ProjectWorkflowSourceBindingRecord } {
    const source = this.registerLocalSource({
      path: input.path,
      ...(input.name === undefined ? {} : { name: input.name }),
    });
    const binding = this.attachToProject(project, {
      sourceId: source.source.id,
      alias: input.alias,
      ...(input.editMode === undefined ? {} : { editMode: input.editMode }),
      ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
    });
    return { source, binding };
  }

  listBindings(projectId: string): ProjectWorkflowSourceBindingRecord[] {
    this.#registry.ensureBuiltInBinding(projectId);
    return this.#registry.listBindingsForProject(projectId);
  }

  getBinding(projectId: string, bindingId: string): ProjectWorkflowSourceBindingRecord {
    if (isBuiltInBindingId(bindingId)) {
      return this.#registry.ensureBuiltInBinding(projectId);
    }
    const binding = this.#registry.getActiveBinding(projectId, bindingId);
    if (binding === null) {
      throw new DevChestraError("E_NOT_FOUND", "Workflow source binding not found.");
    }
    return binding;
  }

  updateBinding(
    projectId: string,
    bindingId: string,
    patch: Omit<UpdateWorkflowSourceBindingInput, "projectId" | "bindingId">,
  ): ProjectWorkflowSourceBindingRecord {
    const targetId = isBuiltInBindingId(bindingId)
      ? this.#registry.ensureBuiltInBinding(projectId).id
      : bindingId;
    return this.#registry.updateBinding({ projectId, bindingId: targetId, ...patch });
  }

  setDefaultBinding(projectId: string, bindingId: string): ProjectWorkflowSourceBindingRecord {
    return this.updateBinding(projectId, bindingId, { isDefault: true });
  }

  async detachFromProject(
    project: WorkflowProject,
    bindingId: string,
  ): Promise<ProjectWorkflowSourceBindingRecord> {
    if (isBuiltInBindingId(bindingId)) {
      throw new DevChestraError("E_CONFLICT", "The built-in workflow source cannot be detached.");
    }
    const binding = this.#registry.getActiveBinding(project.id, bindingId);
    if (binding === null) {
      throw new DevChestraError("E_NOT_FOUND", "Workflow source binding not found.");
    }
    if (this.#onDetachBinding !== undefined) {
      let resolved: ResolvedWorkflowSource;
      try {
        resolved = this.resolve(project, bindingId);
      } catch {
        resolved = this.#fallbackResolved(project, binding);
      }
      let workflowIds: string[] = [];
      try {
        const paths = sourcePaths(resolved.root, resolved.workflowsRelativeDir, { create: false });
        if (paths !== null) workflowIds = listManagedIds(paths);
      } catch {
        workflowIds = [];
      }
      await this.#onDetachBinding({ binding, resolved, workflowIds });
    }
    return this.#registry.detach(project.id, bindingId);
  }

  #fallbackResolved(
    project: WorkflowProject,
    binding: ProjectWorkflowSourceBindingRecord,
  ): ResolvedWorkflowSource {
    const source = binding.sourceId === null ? null : this.#registry.get(binding.sourceId);
    const root = source?.canonicalRoot ?? resolve(project.path);
    return {
      projectId: project.id,
      bindingId: binding.id,
      sourceId: binding.sourceId,
      kind: "local-checkout",
      alias: binding.alias,
      enabled: binding.enabled,
      editMode: binding.editMode,
      isDefault: binding.isDefault,
      layoutRevision: binding.layoutRevision,
      root,
      workflowsDir: join(root, ...LEGACY_WORKFLOWS_DIR.split("/")),
      workflowsRelativeDir: LEGACY_WORKFLOWS_DIR,
      manifest: null,
      bundlePaths: [LEGACY_WORKFLOWS_DIR],
      editable: false,
      missing: !isDirectoryUnlinked(root),
    };
  }

  #builtInResolved(project: WorkflowProject): ResolvedWorkflowSource {
    let binding: ProjectWorkflowSourceBindingRecord | null = null;
    try {
      binding = this.#registry.ensureBuiltInBinding(project.id);
    } catch {
      binding = null;
    }
    const missing = project.missing || !isDirectoryUnlinked(resolve(project.path));
    let root = resolve(project.path);
    if (!missing) {
      try {
        root = realpathSync.native(project.path);
      } catch {
        // `missing` already covers this; keep the unresolved path for errors.
      }
    }
    return {
      projectId: project.id,
      bindingId: binding?.id ?? null,
      sourceId: null,
      kind: "builtin",
      alias: null,
      enabled: true,
      editMode: "editable",
      isDefault: binding?.isDefault ?? true,
      layoutRevision: binding?.layoutRevision ?? 1,
      root,
      workflowsDir: join(root, ".devchestra", "workflows"),
      workflowsRelativeDir: LEGACY_WORKFLOWS_DIR,
      manifest: null,
      bundlePaths: [LEGACY_WORKFLOWS_DIR],
      editable: !missing,
      missing,
    };
  }

  /**
   * Resolve the effective source for a project. Omitted/null/"builtin"
   * binding ids always select the built-in source — attached sources are
   * never searched implicitly.
   */
  resolve(project: WorkflowProject, sourceBindingId?: string | null): ResolvedWorkflowSource {
    if (isBuiltInBindingId(sourceBindingId)) {
      return this.#builtInResolved(project);
    }
    const bindingId = sourceBindingId as string;
    const binding = this.#registry.getActiveBinding(project.id, bindingId);
    if (binding === null) {
      throw new DevChestraError("E_NOT_FOUND", "Workflow source binding not found.");
    }
    if (binding.sourceId === null) return this.#builtInResolved(project);
    const source = this.#registry.get(binding.sourceId);
    if (source === null || source.removedAt !== null) {
      throw new DevChestraError("E_NOT_FOUND", "Workflow source not found.");
    }
    const root = source.canonicalRoot;
    const missing = !isDirectoryUnlinked(root);
    if (missing) {
      return {
        projectId: project.id,
        bindingId: binding.id,
        sourceId: source.id,
        kind: "local-checkout",
        alias: binding.alias,
        enabled: binding.enabled,
        editMode: binding.editMode,
        isDefault: binding.isDefault,
        layoutRevision: binding.layoutRevision,
        root,
        workflowsDir: join(root, ...LEGACY_WORKFLOWS_DIR.split("/")),
        workflowsRelativeDir: LEGACY_WORKFLOWS_DIR,
        manifest: null,
        bundlePaths: [LEGACY_WORKFLOWS_DIR],
        editable: false,
        missing: true,
      };
    }
    const manifest = readSourceManifest(root);
    const workflowsRelativeDir = manifest?.workflowsDir ?? LEGACY_WORKFLOWS_DIR;
    return {
      projectId: project.id,
      bindingId: binding.id,
      sourceId: source.id,
      kind: "local-checkout",
      alias: binding.alias,
      enabled: binding.enabled,
      editMode: binding.editMode,
      isDefault: binding.isDefault,
      layoutRevision: binding.layoutRevision,
      root,
      workflowsDir: join(root, ...workflowsRelativeDir.split("/")),
      workflowsRelativeDir,
      manifest,
      bundlePaths: manifest?.bundlePaths ?? [LEGACY_WORKFLOWS_DIR],
      editable: binding.editMode === "editable" && !missing,
      missing: false,
    };
  }

  /** Workflow ids visible through one binding (empty when the source is missing). */
  workflowIdsFor(project: WorkflowProject, sourceBindingId?: string | null): string[] {
    const resolved = this.resolve(project, sourceBindingId);
    if (resolved.missing) return [];
    const paths = sourcePaths(resolved.root, resolved.workflowsRelativeDir, { create: false });
    return paths === null ? [] : listManagedIds(paths);
  }

  resolveByAlias(project: WorkflowProject, alias: string): ResolvedWorkflowSource {
    const binding = this.#registry.getBindingByAlias(project.id, alias);
    if (binding === null) {
      throw new DevChestraError(
        "E_NOT_FOUND",
        `No workflow source alias '${alias}' in this project.`,
      );
    }
    return this.resolve(project, binding.id);
  }

  /**
   * Serialize `run` under the canonical SOURCE-root lock, so two projects
   * attached to one checkout cannot interleave saves.
   */
  exclusive<T>(
    project: WorkflowProject,
    run: () => Promise<T>,
    sourceBindingId?: string | null,
  ): Promise<T> {
    const resolved = this.resolve(project, sourceBindingId);
    return withProjectLock(resolved.root, run);
  }
}

export { BUILT_IN_SOURCE_BINDING_ID };
