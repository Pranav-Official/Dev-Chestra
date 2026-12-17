import { realpathSync } from "node:fs";
import type { WorkflowTemplate } from "@devchestra/api";
import { isBuiltInBindingId } from "@devchestra/core";
import {
  hashWorkflow,
  MAX_WORKFLOW_FILE_BYTES,
  type NormalizedWorkflow,
  normalizeWorkflow,
  parseWorkflowDraft,
  serializeWorkflow,
  type ValidationReport,
  validateParams,
  validateWorkflow,
  type WorkflowFile,
  workflowNodes,
} from "@devchestra/schema";
import { assertProjectPathAllowed } from "../browser/workflow.js";
import { DevChestraError } from "../errors.js";
import type {
  ResolvedWorkflowSource,
  WorkflowSourceService,
} from "../workflow-sources/registry.js";
import { buildBlueprintWorkflow } from "./blueprints.js";
import {
  assertWorkflowId,
  createManagedFile,
  deleteManagedFile,
  listManagedIds,
  type ManagedFile,
  type ManagedPaths,
  managedPaths,
  readManagedFile,
  readSourcePromptFile,
  replaceManagedFile,
  sourcePaths,
} from "./io.js";
import { withProjectLock } from "./lock.js";

import type { WorkflowProject } from "./project.js";

export type { WorkflowProject } from "./project.js";

export interface WorkflowValidationSummary {
  ok: boolean;
  errors: number;
  warnings: number;
}

export interface WorkflowSourceFields {
  sourceBindingId: string | null;
  workflowSourceId: string | null;
  sourceAlias: string | null;
  editMode: "editable" | "read-only";
  sourceKind: "builtin" | "local-checkout";
}

export interface WorkflowListItemView extends WorkflowSourceFields {
  id: string;
  name: string;
  description: string | null;
  relativeFile: string;
  etag: string;
  updatedAt: number;
  validationSummary: WorkflowValidationSummary;
}

export interface WorkflowDocumentView extends WorkflowSourceFields {
  workflow: WorkflowFile;
  text: string;
  etag: string;
  relativeFile: string;
  validation: ValidationReport;
}

export interface CreateWorkflowInput {
  name: string;
  id?: string;
  template?: WorkflowTemplate;
  workflow?: WorkflowFile;
}

export interface SaveWorkflowInput {
  workflow: WorkflowFile;
}

export interface RunWorkflowInput {
  params?: Record<string, unknown>;
  etag: string;
}

export interface RunWorkflowSnapshot extends WorkflowSourceFields {
  workflowId: string;
  /** Path relative to the SOURCE root (e.g. `workflows/review.json`). */
  workflowFile: string;
  /** Path relative to the source root; same value as `workflowFile`. */
  workflowRelativePath: string;
  snapshot: NormalizedWorkflow;
  snapshotRaw: string;
  workflowHash: string;
  params: Record<string, unknown>;
}

export interface ResolvedChildWorkflow {
  id: string;
  normalized: NormalizedWorkflow;
  hash: string;
  text: string;
  sourceBindingId?: string | null;
  workflowSourceId?: string | null;
  relativeFile?: string;
  sourceAlias?: string | null;
}

/** Explicit source selector carried by source-aware calls. */
export interface WorkflowSourceSelector {
  sourceBindingId?: string | null | undefined;
}

/**
 * Project-bound single-id reader (safe ManagedWorkflowService read only).
 * The engine owns the canonical transitive freeze walker; this never walks.
 */
export type ChildWorkflowReader = (
  project: WorkflowProject,
  workflowId: string,
  options?: WorkflowSourceSelector | { resolved?: ResolvedWorkflowSource },
) => Promise<ResolvedChildWorkflow>;

export interface ManagedWorkflowServiceDeps {
  dataDir: string;
  providers?: string[];
  now?: () => number;
  /**
   * Workflow-source registry. When absent the service is built-in-only
   * (legacy behavior) and an explicit sourceBindingId is rejected.
   */
  sources?: WorkflowSourceService;
}

export class ManagedWorkflowService {
  readonly #dataDir: string;
  readonly #providers: string[] | undefined;
  readonly #sources: WorkflowSourceService | undefined;

  constructor(deps: ManagedWorkflowServiceDeps) {
    this.#dataDir = deps.dataDir;
    this.#providers = deps.providers;
    this.#sources = deps.sources;
  }

  #root(project: WorkflowProject): string {
    if (project.missing) {
      throw new DevChestraError(
        "E_CONFLICT",
        "Project path is missing; relink the project before editing workflows.",
      );
    }
    try {
      return assertProjectPathAllowed(project.path, this.#dataDir);
    } catch (error) {
      if (error instanceof DevChestraError && error.code === "E_NOT_FOUND") {
        throw new DevChestraError(
          "E_CONFLICT",
          "Project path is missing; relink the project before editing workflows.",
        );
      }
      throw error;
    }
  }

  /**
   * Resolves the effective source. Returns null only for the legacy
   * no-registry built-in fallback. An explicit external binding without a
   * configured registry is rejected instead of silently reading built-in
   * files (which would merge two sources' histories).
   */
  #resolveSource(
    project: WorkflowProject,
    selector?: WorkflowSourceSelector | { resolved?: ResolvedWorkflowSource } | null,
  ): ResolvedWorkflowSource | null {
    if (
      selector !== undefined &&
      selector !== null &&
      "resolved" in selector &&
      selector.resolved !== undefined
    ) {
      if (selector.resolved.projectId !== project.id) {
        throw new DevChestraError("E_NOT_FOUND", "Workflow source binding not found.");
      }
      return selector.resolved;
    }
    const sourceBindingId =
      selector !== undefined && selector !== null && "sourceBindingId" in selector
        ? selector.sourceBindingId
        : undefined;
    if (this.#sources === undefined) {
      if (!isBuiltInBindingId(sourceBindingId)) {
        throw new DevChestraError(
          "E_NOT_SUPPORTED",
          "Workflow sources are not configured on this service; compose it with a WorkflowSourceService.",
        );
      }
      return null;
    }
    return this.#sources.resolve(project, sourceBindingId);
  }

  #sourceFields(resolved: ResolvedWorkflowSource | null): WorkflowSourceFields {
    if (resolved === null) {
      return {
        sourceBindingId: null,
        workflowSourceId: null,
        sourceAlias: null,
        editMode: "editable",
        sourceKind: "builtin",
      };
    }
    // Built-in responses keep the legacy null selector fields: `alias:` and
    // explicit binding ids are for external sources, and clients use null to
    // mean the built-in project source.
    const builtin = resolved.kind === "builtin";
    return {
      sourceBindingId: builtin ? null : resolved.bindingId,
      workflowSourceId: builtin ? null : resolved.sourceId,
      sourceAlias: builtin ? null : resolved.alias,
      editMode: resolved.editMode,
      sourceKind: resolved.kind,
    };
  }

  /** Mutations require an enabled, editable, present source. */
  #assertWritable(resolved: ResolvedWorkflowSource | null): void {
    if (resolved === null) return;
    if (!resolved.enabled) {
      throw new DevChestraError(
        "E_CONFLICT",
        "This workflow source binding is disabled; enable it before editing or running.",
      );
    }
    if (resolved.missing) throw this.#missingSourceError(resolved);
    if (resolved.editMode !== "editable") {
      throw new DevChestraError(
        "E_FORBIDDEN",
        "This workflow source is read-only; saves and deletes are rejected.",
      );
    }
  }

  #assertRunnable(resolved: ResolvedWorkflowSource | null): void {
    if (resolved === null) return;
    if (!resolved.enabled) {
      throw new DevChestraError(
        "E_CONFLICT",
        "This workflow source binding is disabled; enable it before running.",
      );
    }
    if (resolved.missing) throw this.#missingSourceError(resolved);
  }

  #missingSourceError(resolved: ResolvedWorkflowSource): DevChestraError {
    return resolved.kind === "builtin"
      ? new DevChestraError(
          "E_CONFLICT",
          "Project path is missing; relink the project before editing workflows.",
        )
      : new DevChestraError(
          "E_CONFLICT",
          "Workflow source path is missing; relink the workflow source before editing workflows.",
        );
  }

  #pathsFor(
    project: WorkflowProject,
    resolved: ResolvedWorkflowSource | null,
    create: boolean,
  ): ManagedPaths {
    if (resolved === null) {
      const root = this.#root(project);
      const paths = managedPaths(root, { create });
      if (paths === null) {
        throw new DevChestraError("E_NOT_FOUND", "The project has no managed workflows yet.");
      }
      return paths;
    }
    if (resolved.missing) throw this.#missingSourceError(resolved);
    const paths = sourcePaths(resolved.root, resolved.workflowsRelativeDir, { create });
    if (paths === null) {
      throw new DevChestraError("E_NOT_FOUND", "The source has no managed workflows yet.");
    }
    return paths;
  }

  #context(
    project: WorkflowProject,
    resolved: ResolvedWorkflowSource | null = null,
  ): {
    providers?: string[];
    projectKind: "git" | "folder";
    allowSourcePromptPaths?: boolean;
  } {
    return {
      projectKind: project.kind,
      ...(this.#providers === undefined ? {} : { providers: this.#providers }),
      ...(resolved?.kind === "local-checkout" && resolved.manifest !== null
        ? { allowSourcePromptPaths: true }
        : {}),
    };
  }

  #validate(
    file: WorkflowFile,
    project: WorkflowProject,
    resolved: ResolvedWorkflowSource | null = null,
  ): ValidationReport {
    return validateWorkflow(file, this.#context(project, resolved));
  }

  #document(
    project: WorkflowProject,
    file: ManagedFile,
    resolved: ResolvedWorkflowSource | null = null,
  ): WorkflowDocumentView {
    const parsed = parseWorkflowJsonOrThrow(file.text);
    if (parsed.id !== file.id) {
      throw new DevChestraError("E_VALIDATION", "Workflow id must equal the file stem.", {
        field: "id",
        expected: file.id,
      });
    }
    const validation = this.#validate(parsed, project, resolved);
    return {
      workflow: parsed,
      text: file.text,
      etag: file.etag,
      relativeFile: file.relativeFile,
      validation,
      ...this.#sourceFields(resolved),
    };
  }

  /**
   * Runs `run` under the same per-project lock that serializes managed creates,
   * saves and removals, so a webhook arm or refresh reads one consistent file.
   * Do not call it from inside another `exclusive` run for the same project.
   */
  exclusive<T>(
    project: WorkflowProject,
    run: () => Promise<T>,
    selector?: WorkflowSourceSelector,
  ): Promise<T> {
    const resolved = this.#resolveSource(project, selector);
    if (resolved === null) {
      return withProjectLock(realpathSync.native(this.#root(project)), run);
    }
    if (resolved.missing) throw this.#missingSourceError(resolved);
    // Lock key is the canonical SOURCE root: two projects sharing one
    // checkout serialize their saves against each other.
    return withProjectLock(resolved.root, run);
  }

  listPage(
    project: WorkflowProject,
    options: { cursor?: string; limit: number; sourceBindingId?: string | null },
  ): { items: WorkflowListItemView[]; nextCursor: string | null } {
    const resolved = this.#resolveSource(project, options);
    if (resolved?.missing) throw this.#missingSourceError(resolved);
    const paths =
      resolved === null
        ? managedPaths(this.#root(project), { create: false })
        : sourcePaths(resolved.root, resolved.workflowsRelativeDir, { create: false });
    if (paths === null) return { items: [], nextCursor: null };
    const ids = listManagedIds(paths);
    let start = 0;
    if (options.cursor !== undefined) {
      const index = ids.indexOf(options.cursor);
      if (index === -1) {
        throw new DevChestraError("E_VALIDATION", "Workflow cursor is not valid for this list.");
      }
      start = index + 1;
    }
    const pageIds = ids.slice(start, start + options.limit);
    const items: WorkflowListItemView[] = [];
    for (const id of pageIds) {
      let file: ManagedFile;
      try {
        file = readManagedFile(paths, id);
      } catch {
        continue;
      }
      try {
        const workflow = parseWorkflowJsonOrThrow(file.text);
        if (workflow.id !== file.id) {
          throw new DevChestraError("E_VALIDATION", "Workflow id must equal the file stem.");
        }
        const validation = this.#validate(workflow, project, resolved);
        items.push({
          id: file.id,
          name: workflow.name,
          description: workflow.description ?? null,
          relativeFile: file.relativeFile,
          etag: file.etag,
          updatedAt: file.updatedAt,
          validationSummary: {
            ok: validation.ok,
            errors: validation.errors.length,
            warnings: validation.warnings.length,
          },
          ...this.#sourceFields(resolved),
        });
      } catch {
        items.push({
          id: file.id,
          name: file.id,
          description: null,
          relativeFile: file.relativeFile,
          etag: file.etag,
          updatedAt: file.updatedAt,
          validationSummary: { ok: false, errors: 1, warnings: 0 },
          ...this.#sourceFields(resolved),
        });
      }
    }
    const hasMore = ids.length > start + pageIds.length;
    const last = pageIds.at(-1);
    return {
      items,
      nextCursor: hasMore && last !== undefined ? last : null,
    };
  }

  get(
    project: WorkflowProject,
    id: string,
    selector?: WorkflowSourceSelector,
  ): WorkflowDocumentView {
    assertWorkflowId(id);
    const resolved = this.#resolveSource(project, selector);
    const paths = this.#pathsFor(project, resolved, false);
    return this.#document(project, readManagedFile(paths, id), resolved);
  }

  async create(
    project: WorkflowProject,
    input: CreateWorkflowInput,
    selector?: WorkflowSourceSelector,
  ): Promise<WorkflowDocumentView> {
    if (
      input.workflow !== undefined &&
      (input.workflow.id !== input.id ||
        input.workflow.name !== input.name ||
        input.template !== undefined)
    ) {
      throw new DevChestraError(
        "E_VALIDATION",
        "Workflow id and name must match the create request; template cannot be combined with workflow.",
      );
    }
    const resolved = this.#resolveSource(project, selector);
    this.#assertWritable(resolved);
    const paths = this.#pathsFor(project, resolved, true);
    const explicitId = input.id === undefined ? null : assertWorkflowId(input.id);
    const template = input.template ?? "blank";
    return withProjectLock(paths.root, async () => {
      const baseId = explicitId ?? idFromName(input.name);
      const attempts = explicitId === null ? 100 : 1;
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        const id = attempt === 0 ? baseId : `${baseId.slice(0, 60)}-${attempt + 1}`;
        const file = input.workflow ?? buildBlueprintWorkflow(template, id, input.name);
        const text = serializeOrThrow(file);
        assertSize(text);
        try {
          const created = createManagedFile(paths, id, Buffer.from(text, "utf8"));
          return this.#document(project, created, resolved);
        } catch (error) {
          if (
            explicitId === null &&
            error instanceof DevChestraError &&
            error.code === "E_CONFLICT"
          ) {
            continue;
          }
          throw error;
        }
      }
      throw new DevChestraError("E_CONFLICT", "Could not allocate a workflow id.");
    });
  }

  async save(
    project: WorkflowProject,
    id: string,
    workflow: WorkflowFile,
    expectedEtag: string,
    selector?: WorkflowSourceSelector,
  ): Promise<WorkflowDocumentView> {
    assertWorkflowId(id);
    if (workflow.id !== id) {
      throw new DevChestraError("E_VALIDATION", "Workflow id must equal the file stem.", {
        field: "id",
        expected: id,
      });
    }
    const parsed = parseWorkflowOrThrow(workflow);
    const text = serializeOrThrow(parsed);
    assertSize(text);
    const resolved = this.#resolveSource(project, selector);
    this.#assertWritable(resolved);
    const paths = this.#pathsFor(project, resolved, true);
    return withProjectLock(paths.root, async () => {
      const saved = replaceManagedFile(paths, id, Buffer.from(text, "utf8"), expectedEtag);
      return this.#document(project, saved, resolved);
    });
  }

  async remove(
    project: WorkflowProject,
    id: string,
    expectedEtag: string,
    selector?: WorkflowSourceSelector,
  ): Promise<void> {
    assertWorkflowId(id);
    const resolved = this.#resolveSource(project, selector);
    this.#assertWritable(resolved);
    const paths = this.#pathsFor(project, resolved, false);
    await withProjectLock(paths.root, async () => {
      deleteManagedFile(paths, id, expectedEtag);
    });
  }

  validate(
    project: WorkflowProject,
    id: string,
    workflow: WorkflowFile,
    selector?: WorkflowSourceSelector,
  ): ValidationReport {
    // Validation is against the TARGET project's kind/providers; the source
    // only selects which file the route id refers to. Resolve so an unknown
    // or disabled binding fails the same way as the other routes.
    const resolved = this.#resolveSource(project, selector);
    this.#assertRunnable(resolved);
    assertWorkflowId(id);
    const parsed = parseWorkflowOrThrow(workflow);
    const validation = this.#validate(parsed, project, resolved);
    if (parsed.id !== id) {
      return {
        ...validation,
        ok: false,
        errors: [
          {
            severity: "error",
            code: "E_WORKFLOW_ID",
            message: `Workflow id '${parsed.id}' must equal the route id '${id}'.`,
            pointer: "/id",
          },
          ...validation.errors,
        ],
      };
    }
    return validation;
  }

  /**
   * Prompt assets for one workflow. External sources resolve `promptFile`
   * from the SOURCE root and inline it; the built-in source keeps the
   * historic managed-run rejection so existing behavior does not change.
   */
  #promptsFor(
    workflow: WorkflowFile,
    resolved: ResolvedWorkflowSource | null,
    surface: string,
  ): Record<string, string> | undefined {
    const nodes = [...workflowNodes(workflow.graph)].filter(
      (node) => node.type === "agent" && node.promptFile !== undefined,
    );
    if (nodes.length === 0) return undefined;
    if (resolved === null || resolved.kind === "builtin") {
      throw new DevChestraError(
        "E_NOT_SUPPORTED",
        `promptFile is not supported for ${surface} yet; inline the prompt and save.`,
        { nodeIds: nodes.map((node) => node.id) },
      );
    }
    const prompts: Record<string, string> = {};
    for (const node of nodes) {
      if (node.type !== "agent" || node.promptFile === undefined) continue;
      prompts[node.promptFile] = readSourcePromptFile(resolved.root, node.promptFile);
    }
    return prompts;
  }

  async run(
    project: WorkflowProject,
    id: string,
    input: RunWorkflowInput,
    selector?: WorkflowSourceSelector,
  ): Promise<RunWorkflowSnapshot> {
    assertWorkflowId(id);
    const resolved = this.#resolveSource(project, selector);
    this.#assertRunnable(resolved);
    const paths = this.#pathsFor(project, resolved, false);
    const file = readManagedFile(paths, id);
    if (file.etag !== input.etag) {
      throw new DevChestraError(
        "E_CONFLICT",
        "The workflow changed on disk. Review and save it before running.",
        { currentEtag: file.etag },
      );
    }
    const workflow = parseWorkflowJsonOrThrow(file.text);
    if (workflow.id !== id) {
      throw new DevChestraError("E_VALIDATION", "Workflow id must equal the file stem.", {
        field: "id",
        expected: id,
      });
    }
    const prompts = this.#promptsFor(workflow, resolved, "managed workflow runs");
    const validation = this.#validate(workflow, project, resolved);
    if (!validation.ok) {
      throw new DevChestraError(
        "E_VALIDATION",
        `Workflow is invalid: ${validation.errors[0]?.message ?? "unknown error"}`,
        { issues: validation.errors, warnings: validation.warnings },
      );
    }
    const params = validateParams(
      workflow,
      (input.params ?? {}) as Record<string, string | number | boolean>,
    );
    if (!params.ok) {
      throw new DevChestraError("E_VALIDATION", "Run parameters are invalid", {
        issues: params.errors,
      });
    }
    const normalized = normalizeWorkflow(workflow, {
      ...(prompts === undefined ? {} : { prompts }),
      ...(resolved?.kind === "local-checkout" && resolved.manifest !== null
        ? { allowSourcePromptPaths: true }
        : {}),
    });
    if (!normalized.ok) {
      throw new DevChestraError("E_VALIDATION", normalized.error.message, normalized.error.details);
    }
    const workflowHash = await hashWorkflow(normalized.value);
    return {
      workflowId: id,
      workflowFile: file.relativeFile,
      workflowRelativePath: file.relativeFile,
      snapshot: normalized.value,
      snapshotRaw: file.text,
      workflowHash,
      params: input.params ?? {},
      ...this.#sourceFields(resolved),
    };
  }

  /**
   * Project-bound single-id child read for the engine resolver.
   * Parse+validate+normalize through the managed file service (size/id limits
   * enforced by readManagedFile). Never walks transitively itself: the engine
   * owns recursive resolution, cycle detection and depth limits.
   */
  async readChildNormalized(
    project: WorkflowProject,
    workflowId: string,
    selector?: WorkflowSourceSelector | { resolved?: ResolvedWorkflowSource },
  ): Promise<ResolvedChildWorkflow> {
    assertWorkflowId(workflowId);
    const resolved = this.#resolveSource(project, selector);
    this.#assertRunnable(resolved);
    const paths = this.#pathsFor(project, resolved, false);
    let file: ManagedFile;
    try {
      file = readManagedFile(paths, workflowId);
    } catch {
      throw new DevChestraError("E_NOT_FOUND", `Child workflow '${workflowId}' was not found.`);
    }
    const workflow = parseWorkflowJsonOrThrow(file.text);
    if (workflow.id !== workflowId) {
      throw new DevChestraError("E_VALIDATION", "Workflow id must equal the file stem.");
    }
    const prompts = this.#promptsFor(workflow, resolved, "child workflow runs");
    const validation = this.#validate(workflow, project, resolved);
    if (!validation.ok) {
      throw new DevChestraError(
        "E_VALIDATION",
        `Child workflow '${workflowId}' is invalid: ${validation.errors[0]?.message ?? "unknown error"}`,
        { issues: validation.errors },
      );
    }
    const normal = normalizeWorkflow(workflow, {
      ...(prompts === undefined ? {} : { prompts }),
      ...(resolved?.kind === "local-checkout" && resolved.manifest !== null
        ? { allowSourcePromptPaths: true }
        : {}),
    });
    if (!normal.ok) {
      throw new DevChestraError("E_VALIDATION", normal.error.message, normal.error.details);
    }
    const hash = await hashWorkflow(normal.value);
    const external = resolved !== null && resolved.kind !== "builtin";
    return {
      id: workflowId,
      normalized: normal.value,
      hash,
      text: file.text,
      sourceBindingId: external ? resolved.bindingId : null,
      workflowSourceId: external ? resolved.sourceId : null,
      relativeFile: file.relativeFile,
      sourceAlias: external ? resolved.alias : null,
    };
  }
}

function parseWorkflowOrThrow(value: unknown): WorkflowFile {
  const parsed = parseWorkflowDraft(value);
  if (!parsed.ok)
    throw new DevChestraError("E_VALIDATION", parsed.error.message, parsed.error.details);
  return parsed.value;
}

function parseWorkflowJsonOrThrow(text: string): WorkflowFile {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new DevChestraError("E_VALIDATION", "Workflow file is not valid JSON.");
  }
  return parseWorkflowOrThrow(raw);
}

function serializeOrThrow(file: WorkflowFile): string {
  const serialized = serializeWorkflow(file);
  if (!serialized.ok) {
    const details = serialized.error.details;
    if (typeof details === "object" && details !== null && "maxBytes" in details) {
      throw new DevChestraError("E_PAYLOAD_TOO_LARGE", serialized.error.message, details);
    }
    throw new DevChestraError("E_VALIDATION", serialized.error.message, details);
  }
  return serialized.value;
}

function assertSize(text: string): void {
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > MAX_WORKFLOW_FILE_BYTES) {
    throw new DevChestraError("E_PAYLOAD_TOO_LARGE", "Workflow file exceeds the 1 MiB limit.", {
      bytes,
      maxBytes: MAX_WORKFLOW_FILE_BYTES,
    });
  }
}

function idFromName(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 64)
    .replace(/-+$/u, "");
  return slug === "" ? "workflow" : slug;
}
