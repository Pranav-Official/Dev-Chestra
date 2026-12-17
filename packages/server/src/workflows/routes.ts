import {
  createWorkflowRequestSchema,
  saveWorkflowRequestSchema,
  startRunResponseSchema,
  startWorkflowRunRequestSchema,
  validateWorkflowRequestSchema,
  type WorkflowDocumentResponse,
  workflowGroupsDocumentSchema,
} from "@devchestra/api";
import { type JsonObject, workflowGroupKey } from "@devchestra/core";
import type { Context, Hono } from "hono";
import type {
  BrowserProviderSettingsPort,
  BrowserQueryPort,
  BrowserRunControllerPort,
  BrowserWorkspacePort,
  ProjectView,
} from "../browser/ports.js";
import { disabledClisRequired, providersOffResponse } from "../browser/provider-guard.js";
import { readJsonObject } from "../browser/security.js";
import { assertProjectPathAllowed } from "../browser/workflow.js";
import { normalizeRunWorkspace, validateRunWorkspace } from "../browser/workspaces.js";
import { DevChestraError, errorBody } from "../errors.js";
import {
  type PreparedWorkflowExecution,
  WorkflowBundleService,
} from "../workflow-sources/bundles.js";
import type { WorkflowSourceService } from "../workflow-sources/registry.js";
import { readWorkflowGroups, saveWorkflowGroups } from "./groups.js";
import { parseIfMatch, quoteEtag } from "./io.js";
import type {
  ManagedWorkflowService,
  RunWorkflowSnapshot,
  WorkflowDocumentView,
  WorkflowListItemView,
  WorkflowProject,
} from "./service.js";

const MAX_WORKFLOW_JSON_BYTES = 2 * 1024 * 1024;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;
const CURSOR = /^[A-Za-z0-9_-]{1,512}$/u;

/**
 * Best-effort hooks for webhook triggers. Both run after the file change has committed.
 * `sourceBindingId` is the explicit selector the request used (undefined =
 * built-in); trigger state is keyed by it, so a save in one source must never
 * refresh the other source's armed revision.
 */
export interface WorkflowWebhookHooks {
  /** Refreshes an armed trigger after a valid save. Must not throw. */
  afterSave(
    project: WorkflowProject,
    workflowId: string,
    sourceBindingId?: string | null,
  ): Promise<void>;
  /** Disarms the trigger of a deleted workflow. Must not throw. */
  afterDelete(project: WorkflowProject, workflowId: string, sourceBindingId?: string | null): void;
}

export interface WorkflowRouteDeps {
  store: BrowserQueryPort;
  controller: BrowserRunControllerPort;
  service: ManagedWorkflowService;
  /** Source registry for group membership keys; absent = built-in groups only. */
  sources?: WorkflowSourceService;
  dataDir: string;
  workspaceService?: BrowserWorkspacePort;
  providerSettings?: BrowserProviderSettingsPort;
  webhooks?: WorkflowWebhookHooks;
  /** Same hook shape as webhooks, for polling triggers. */
  polling?: WorkflowWebhookHooks;
  validate: (name: string, value: unknown) => void;
}

function toProject(project: ProjectView): WorkflowProject {
  return {
    id: project.id,
    path: project.path,
    kind: project.kind,
    missing: project.missing,
  };
}

function conflictResponse(c: Context, error: DevChestraError): Response {
  const details = error.details;
  const currentEtag =
    typeof details === "object" && details !== null
      ? (details as { currentEtag?: unknown }).currentEtag
      : undefined;
  if (typeof currentEtag === "string") {
    c.header("ETag", quoteEtag(currentEtag));
  }
  const { status } = error;
  return c.json(errorBody("E_CONFLICT", error.message, error.details), status as 409);
}

function isConflict(error: unknown): error is DevChestraError {
  return error instanceof DevChestraError && error.code === "E_CONFLICT";
}

function encodeCursor(id: string): string {
  return Buffer.from(id, "utf8").toString("base64url");
}

function decodeCursor(value: string): string | null {
  if (!CURSOR.test(value)) return null;
  try {
    const decoded = Buffer.from(value, "base64url").toString("utf8");
    return /^[a-z0-9-]{1,64}$/u.test(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

function documentResponse(
  deps: WorkflowRouteDeps,
  c: Context,
  document: WorkflowDocumentView,
  status: 200 | 201 = 200,
): Response {
  c.header("ETag", quoteEtag(document.etag));
  const body: WorkflowDocumentResponse = document;
  deps.validate("WorkflowDocumentResponse", body);
  return c.json(body, status);
}

export function mountWorkflowRoutes(app: Hono, deps: WorkflowRouteDeps): void {
  const project = async (pid: string): Promise<ProjectView | Response> => {
    const found = await deps.store.getProject(pid);
    if (found === null) return errorResponse(404, "Project not found.");
    return found;
  };

  /** Optional explicit source selector. Omitted = built-in source (legacy). */
  const sourceBindingId = (c: Context): string | undefined | Response => {
    const raw = c.req.query("sourceBindingId");
    if (raw === undefined) return undefined;
    if (raw.length < 1 || raw.length > 128) {
      return c.json(errorBody("E_VALIDATION", "sourceBindingId is invalid."), 400);
    }
    return raw;
  };

  /** Group membership keys for every workflow visible to this project. */
  const knownWorkflowKeys = (found: ProjectView): ReadonlySet<string> | undefined => {
    if (deps.sources === undefined) return undefined;
    const keys = new Set<string>();
    try {
      const workflowProject = toProject(found);
      for (const binding of deps.sources.listBindings(found.id)) {
        try {
          for (const workflowId of deps.sources.workflowIdsFor(workflowProject, binding.id)) {
            keys.add(
              workflowGroupKey({
                sourceBindingId: binding.kind === "builtin" ? null : binding.id,
                workflowId,
              }),
            );
          }
        } catch {
          // A missing/broken source contributes no keys; its existing
          // memberships stay untouched, but new ones cannot be attached.
        }
      }
    } catch {
      return undefined;
    }
    return keys;
  };

  app.get("/api/projects/:pid/workflow-groups", async (c) => {
    const found = await project(c.req.param("pid"));
    if (found instanceof Response) return found;
    return c.json(readWorkflowGroups(toProject(found), deps.dataDir));
  });

  app.put("/api/projects/:pid/workflow-groups", async (c) => {
    const found = await project(c.req.param("pid"));
    if (found instanceof Response) return found;
    const raw = await readJsonObject(c, { maxBytes: MAX_WORKFLOW_JSON_BYTES });
    const parsed = workflowGroupsDocumentSchema.safeParse(raw);
    if (!parsed.success)
      return c.json(errorBody("E_VALIDATION", "Workflow groups are invalid."), 400);
    const etag = parseIfMatch(c.req.header("If-Match"));
    const known = knownWorkflowKeys(found);
    return c.json(
      await saveWorkflowGroups(
        toProject(found),
        deps.dataDir,
        parsed.data,
        etag,
        known === undefined ? {} : { knownWorkflowKeys: known },
      ),
    );
  });

  app.get("/api/projects/:pid/workflows", async (c) => {
    const found = await project(c.req.param("pid"));
    if (found instanceof Response) return found;
    const rawLimit = c.req.query("limit");
    const limit = rawLimit === undefined ? DEFAULT_LIMIT : Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
      return c.json(errorBody("E_VALIDATION", "limit must be between 1 and 500."), 400);
    }
    const cursorQuery = c.req.query("cursor");
    const cursor = cursorQuery === undefined ? null : decodeCursor(cursorQuery);
    if (cursorQuery !== undefined && cursor === null) {
      return c.json(errorBody("E_VALIDATION", "Workflow cursor is invalid."), 400);
    }
    const bindingQuery = sourceBindingId(c);
    if (bindingQuery instanceof Response) return bindingQuery;
    let page: { items: WorkflowListItemView[]; nextCursor: string | null };
    try {
      page = deps.service.listPage(toProject(found), {
        limit,
        ...(cursor === null ? {} : { cursor }),
        ...(bindingQuery === undefined ? {} : { sourceBindingId: bindingQuery }),
      });
    } catch (error) {
      if (error instanceof DevChestraError && error.code === "E_VALIDATION") {
        return c.json(errorBody("E_VALIDATION", error.message, error.details), 400);
      }
      throw error;
    }
    const body = {
      items: page.items,
      nextCursor: page.nextCursor === null ? null : encodeCursor(page.nextCursor),
    };
    deps.validate("WorkflowListResponse", body);
    return c.json(body);
  });

  app.post("/api/projects/:pid/workflows", async (c) => {
    const found = await project(c.req.param("pid"));
    if (found instanceof Response) return found;
    const raw = await readJsonObject(c, { maxBytes: MAX_WORKFLOW_JSON_BYTES });
    const parsed = createWorkflowRequestSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json(errorBody("E_VALIDATION", "Create-workflow body is invalid."), 400);
    }
    const bindingQuery = sourceBindingId(c);
    if (bindingQuery instanceof Response) return bindingQuery;
    try {
      const document = await deps.service.create(
        toProject(found),
        parsed.data,
        bindingQuery === undefined ? undefined : { sourceBindingId: bindingQuery },
      );
      return documentResponse(deps, c, document, 201);
    } catch (error) {
      if (isConflict(error)) return conflictResponse(c, error);
      throw error;
    }
  });

  app.get("/api/projects/:pid/workflows/:wid", async (c) => {
    const found = await project(c.req.param("pid"));
    if (found instanceof Response) return found;
    const bindingQuery = sourceBindingId(c);
    if (bindingQuery instanceof Response) return bindingQuery;
    try {
      const document = deps.service.get(
        toProject(found),
        c.req.param("wid"),
        bindingQuery === undefined ? undefined : { sourceBindingId: bindingQuery },
      );
      return documentResponse(deps, c, document);
    } catch (error) {
      if (isConflict(error)) return conflictResponse(c, error);
      throw error;
    }
  });

  app.put("/api/projects/:pid/workflows/:wid", async (c) => {
    const found = await project(c.req.param("pid"));
    if (found instanceof Response) return found;
    const expected = parseIfMatch(c.req.header("if-match"));
    const bindingQuery = sourceBindingId(c);
    if (bindingQuery instanceof Response) return bindingQuery;
    const raw = await readJsonObject(c, { maxBytes: MAX_WORKFLOW_JSON_BYTES });
    const parsed = saveWorkflowRequestSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json(errorBody("E_VALIDATION", "Save-workflow body is invalid."), 400);
    }
    try {
      const document = await deps.service.save(
        toProject(found),
        c.req.param("wid"),
        parsed.data.workflow,
        expected,
        bindingQuery === undefined ? undefined : { sourceBindingId: bindingQuery },
      );
      await deps.webhooks?.afterSave(toProject(found), c.req.param("wid"), bindingQuery);
      await deps.polling?.afterSave(toProject(found), c.req.param("wid"), bindingQuery);
      return documentResponse(deps, c, document);
    } catch (error) {
      if (isConflict(error)) return conflictResponse(c, error);
      throw error;
    }
  });

  app.delete("/api/projects/:pid/workflows/:wid", async (c) => {
    const found = await project(c.req.param("pid"));
    if (found instanceof Response) return found;
    const expected = parseIfMatch(c.req.header("if-match"));
    const bindingQuery = sourceBindingId(c);
    if (bindingQuery instanceof Response) return bindingQuery;
    try {
      await deps.service.remove(
        toProject(found),
        c.req.param("wid"),
        expected,
        bindingQuery === undefined ? undefined : { sourceBindingId: bindingQuery },
      );
      // Deletion has already succeeded; no hook below may change that response.
      try {
        deps.webhooks?.afterDelete(toProject(found), c.req.param("wid"), bindingQuery);
      } catch {
        /* If the disarm failed, the trigger stays armed until someone disarms it explicitly. */
      }
      try {
        deps.polling?.afterDelete(toProject(found), c.req.param("wid"), bindingQuery);
      } catch {
        /* Same as webhooks above: the poller stays until someone disarms it explicitly. */
      }
      try {
        const current = readWorkflowGroups(toProject(found), deps.dataDir);
        const memberships = { ...current.document.memberships };
        let groupBindingId = bindingQuery ?? null;
        if (groupBindingId !== null && groupBindingId !== "builtin") {
          try {
            if (deps.sources?.getBinding(found.id, groupBindingId).kind === "builtin") {
              groupBindingId = null;
            }
          } catch {
            /* workflow removal only succeeds for an active binding; keep selector */
          }
        }
        const groupKey = workflowGroupKey({
          sourceBindingId: groupBindingId,
          workflowId: c.req.param("wid"),
        });
        if (memberships[groupKey] !== undefined) {
          delete memberships[groupKey];
          await saveWorkflowGroups(
            toProject(found),
            deps.dataDir,
            { ...current.document, memberships },
            current.etag,
          );
        }
      } catch {
        /* Preserve the successful workflow deletion. */
      }
      return c.body(null, 204);
    } catch (error) {
      if (isConflict(error)) return conflictResponse(c, error);
      throw error;
    }
  });

  app.post("/api/projects/:pid/workflows/:wid/validate", async (c) => {
    const found = await project(c.req.param("pid"));
    if (found instanceof Response) return found;
    const bindingQuery = sourceBindingId(c);
    if (bindingQuery instanceof Response) return bindingQuery;
    const raw = await readJsonObject(c, { maxBytes: MAX_WORKFLOW_JSON_BYTES });
    const parsed = validateWorkflowRequestSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json(errorBody("E_VALIDATION", "Validate-workflow body is invalid."), 400);
    }
    const validation = deps.service.validate(
      toProject(found),
      c.req.param("wid"),
      parsed.data.workflow,
      bindingQuery === undefined ? undefined : { sourceBindingId: bindingQuery },
    );
    const body = { validation };
    deps.validate("ValidateWorkflowResponse", body);
    return c.json(body);
  });

  app.post("/api/projects/:pid/workflows/:wid/runs", async (c) => {
    const found = await project(c.req.param("pid"));
    if (found instanceof Response) return found;
    const raw = await readJsonObject(c, { maxBytes: MAX_WORKFLOW_JSON_BYTES });
    const parsed = startWorkflowRunRequestSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json(errorBody("E_VALIDATION", "Start-workflow-run body is invalid."), 400);
    }
    const idempotencyKey = c.req.header("idempotency-key");
    if (
      idempotencyKey !== undefined &&
      idempotencyKey !== "" &&
      !/^[A-Za-z0-9._:-]{1,200}$/u.test(idempotencyKey)
    ) {
      return c.json(errorBody("E_VALIDATION", "Idempotency-Key is invalid."), 400);
    }
    const bindingQuery = sourceBindingId(c);
    if (bindingQuery instanceof Response) return bindingQuery;
    let snapshot: RunWorkflowSnapshot;
    try {
      snapshot = await deps.service.run(
        toProject(found),
        c.req.param("wid"),
        parsed.data,
        bindingQuery === undefined ? undefined : { sourceBindingId: bindingQuery },
      );
    } catch (error) {
      if (isConflict(error)) return conflictResponse(c, error);
      throw error;
    }
    if (deps.providerSettings !== undefined) {
      const off = disabledClisRequired(snapshot.snapshot, deps.providerSettings.disabled());
      if (off.length > 0) return c.json(providersOffResponse(off), 409);
    }
    let root: string;
    try {
      root = assertProjectPathAllowed(found.path, deps.dataDir);
    } catch (error) {
      if (error instanceof DevChestraError && error.code === "E_NOT_FOUND") {
        return c.json(
          errorBody(
            "E_CONFLICT",
            "Project path is missing; relink the project before starting a run.",
          ),
          409,
        );
      }
      throw error;
    }
    const workspace = await validateRunWorkspace(
      deps.workspaceService,
      root,
      normalizeRunWorkspace(parsed.data.workspace),
    );
    let prepared: PreparedWorkflowExecution | undefined;
    if (
      snapshot.sourceKind === "local-checkout" &&
      snapshot.sourceBindingId !== null &&
      snapshot.sourceBindingId !== undefined
    ) {
      if (deps.sources === undefined) {
        throw new DevChestraError(
          "E_NOT_SUPPORTED",
          "External workflow runs require the workflow-source registry.",
        );
      }
      const resolved = deps.sources.resolve(toProject(found), snapshot.sourceBindingId);
      if (resolved.kind !== "local-checkout" || resolved.bindingId === null) {
        throw new DevChestraError("E_NOT_FOUND", "Workflow source binding not found.");
      }
      const bundles = new WorkflowBundleService({
        dataDir: deps.dataDir,
        ...(deps.store.workflowBundles === undefined
          ? {}
          : { store: { workflowBundles: deps.store.workflowBundles } }),
      });
      prepared = await bundles.prepareExecution({
        sourceRoot: resolved.root,
        workflowId: snapshot.workflowId,
        bindingId: resolved.bindingId,
        sourceId: resolved.sourceId,
        alias: resolved.alias,
        projectKind: found.kind,
      });
      // The ETag check above locked the live definition; refuse to launch if
      // the source bytes changed between that check and the frozen capture.
      if (prepared.root.text !== snapshot.snapshotRaw) {
        throw new DevChestraError(
          "E_CONFLICT",
          "The workflow source changed while preparing the run. Review it and retry.",
        );
      }
    }
    const provenance =
      prepared === undefined
        ? undefined
        : {
            sourceBindingId: prepared.provenance.sourceBindingId,
            workflowId: snapshot.workflowId,
            workflowSourceId: prepared.provenance.workflowSourceId ?? null,
            sourceAlias: prepared.provenance.sourceAlias ?? null,
            bundleDigest: prepared.provenance.bundleDigest,
            executionRevision: prepared.provenance.executionRevision,
            ...(prepared.provenance.layoutVersion === undefined
              ? {}
              : { layoutVersion: prepared.provenance.layoutVersion }),
            workflowRelativePath: prepared.provenance.workflowRelativePath ?? null,
          };
    const result = await deps.controller.startRun({
      projectId: found.id,
      workflowId: snapshot.workflowId,
      workflowFile: snapshot.workflowFile,
      snapshot: prepared?.root.normalized ?? snapshot.snapshot,
      snapshotRaw: prepared?.root.text ?? snapshot.snapshotRaw,
      params: snapshot.params as JsonObject,
      workspace,
      ...(prepared === undefined || provenance === undefined
        ? {}
        : {
            sourceBindingId: prepared.provenance.sourceBindingId,
            workflowSourceId: prepared.provenance.workflowSourceId ?? null,
            workflowRelativePath:
              prepared.provenance.workflowRelativePath ?? snapshot.workflowRelativePath,
            sourceAlias: prepared.provenance.sourceAlias ?? null,
            sourceProvenance: provenance,
            workflowDependencies: prepared.dependencies,
          }),
      ...(idempotencyKey === undefined || idempotencyKey === "" ? {} : { idempotencyKey }),
    });
    const response = {
      runId: result.runId,
      duplicate: result.duplicate,
      status: result.status,
    };
    startRunResponseSchema.parse(response);
    deps.validate("StartRunResponse", response);
    return c.json(response, 202);
  });

  // Parent-child provenance (refs only, paginated, max 100/page). Child
  // results resolve via run detail / outputs endpoints, never hydrated here.
  app.get("/api/runs/:rid/children", async (c) => {
    const runId = c.req.param("rid");
    const found = await deps.store.getRun(runId);
    if (found === null) return c.json(errorBody("E_NOT_FOUND", "Run not found."), 404);
    const rawLimit = c.req.query("limit");
    const limit = rawLimit === undefined ? 50 : Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      return c.json(errorBody("E_VALIDATION", "limit must be between 1 and 100."), 400);
    }
    const cursor = c.req.query("cursor") ?? undefined;
    if (cursor !== undefined && !/^\d{1,10}$/u.test(cursor)) {
      return c.json(errorBody("E_VALIDATION", "cursor is invalid."), 400);
    }
    if (!deps.store.listRunChildren) {
      return c.json(errorBody("E_NOT_SUPPORTED", "Run children inspection is unavailable."), 501);
    }
    const page = await deps.store.listRunChildren(runId, {
      ...(cursor === undefined ? {} : { cursor }),
      limit,
    });
    deps.validate("RunChildrenResponse", page);
    return c.json(page);
  });

  // Foreach per-item refs (max 100/page). Per-item result values resolve via
  // GET /api/runs/:rid/outputs/:outputId using the returned outputId.
  app.get("/api/runs/:rid/foreach/:sourceId/items", async (c) => {
    const runId = c.req.param("rid");
    const sourceId = c.req.param("sourceId");
    const found = await deps.store.getRun(runId);
    if (found === null) return c.json(errorBody("E_NOT_FOUND", "Run not found."), 404);
    const rawLimit = c.req.query("limit");
    const limit = rawLimit === undefined ? 50 : Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      return c.json(errorBody("E_VALIDATION", "limit must be between 1 and 100."), 400);
    }
    const cursor = c.req.query("cursor") ?? undefined;
    if (cursor !== undefined && !/^\d{1,10}$/u.test(cursor)) {
      return c.json(errorBody("E_VALIDATION", "cursor is invalid."), 400);
    }
    if (!deps.store.listForeachItems) {
      return c.json(errorBody("E_NOT_SUPPORTED", "Foreach item inspection is unavailable."), 501);
    }
    const page = await deps.store.listForeachItems(runId, sourceId, {
      ...(cursor === undefined ? {} : { cursor }),
      limit,
    });
    if (page === null) return c.json(errorBody("E_NOT_FOUND", "Foreach source not found."), 404);
    deps.validate("ForeachItemsResponse", page);
    return c.json(page);
  });
}

function errorResponse(status: 404, message: string): Response {
  return Response.json(errorBody("E_NOT_FOUND", message), { status });
}
