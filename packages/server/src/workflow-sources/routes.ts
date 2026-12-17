import {
  attachWorkflowSourceRequestSchema,
  type ProjectWorkflowSourceView,
  registerWorkflowSourceRequestSchema,
  relinkWorkflowSourceRequestSchema,
  updateWorkflowSourceBindingRequestSchema,
  type WorkflowSourceView,
} from "@devchestra/api";
import type { ProjectWorkflowSourceBindingRecord, WorkflowSourceRecord } from "@devchestra/store";
import type { Context, Hono } from "hono";
import type { BrowserQueryPort, ProjectView } from "../browser/ports.js";
import { readJsonObject } from "../browser/security.js";
import { DevChestraError, errorBody } from "../errors.js";
import type { WorkflowProject } from "../workflows/service.js";
import type { ManagedWorkflowSourceView, WorkflowSourceService } from "./registry.js";

const MAX_JSON_BYTES = 64 * 1024;

/** Hono params are typed as possibly absent under strict settings; routes always provide them. */
function routeParam(c: Context, name: string): string {
  const value = c.req.param(name);
  if (value === undefined || value === "") {
    throw new DevChestraError("E_VALIDATION", `${name} is invalid.`);
  }
  return value;
}

export interface WorkflowSourceRouteDeps {
  store: BrowserQueryPort;
  /** Null/omitted → every source route answers 501 (built-in-only composition). */
  sources?: WorkflowSourceService | null;
  validate: (name: string, value: unknown) => void;
}

function toSourceView(view: ManagedWorkflowSourceView): WorkflowSourceView {
  const source: WorkflowSourceRecord = view.source;
  return {
    id: source.id,
    kind: source.kind,
    name: source.name,
    canonicalRoot: source.canonicalRoot,
    missing: view.missing,
    health: view.health,
    manifest: view.manifest,
    workflowsDir: view.workflowsDir,
    createdAt: source.createdAt,
    updatedAt: source.updatedAt,
  };
}

function toBindingView(binding: ProjectWorkflowSourceBindingRecord): ProjectWorkflowSourceView {
  return {
    bindingId: binding.id,
    projectId: binding.projectId,
    sourceId: binding.sourceId,
    kind: binding.kind,
    alias: binding.alias,
    enabled: binding.enabled,
    editMode: binding.editMode,
    isDefault: binding.isDefault,
    layoutRevision: binding.layoutRevision,
    createdAt: binding.createdAt,
    updatedAt: binding.updatedAt,
  };
}

function toProject(project: ProjectView): WorkflowProject {
  return {
    id: project.id,
    path: project.path,
    kind: project.kind,
    missing: project.missing,
  };
}

export function mountWorkflowSourceRoutes(app: Hono, deps: WorkflowSourceRouteDeps): void {
  const sources = (): WorkflowSourceService | Response => {
    if (deps.sources === undefined || deps.sources === null) {
      return Response.json(
        errorBody("E_NOT_SUPPORTED", "Workflow sources are not available on this server."),
        { status: 501 },
      );
    }
    return deps.sources;
  };

  const project = async (pid: string): Promise<ProjectView | Response> => {
    const found = await deps.store.getProject(pid);
    if (found === null) {
      return Response.json(errorBody("E_NOT_FOUND", "Project not found."), { status: 404 });
    }
    return found;
  };

  app.post("/api/workflow-sources", async (c: Context) => {
    const service = sources();
    if (service instanceof Response) return service;
    const raw = await readJsonObject(c, { maxBytes: MAX_JSON_BYTES });
    const parsed = registerWorkflowSourceRequestSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json(errorBody("E_VALIDATION", "Register-workflow-source body is invalid."), 400);
    }
    const view = service.registerLocalSource({
      path: parsed.data.path,
      ...(parsed.data.name === undefined ? {} : { name: parsed.data.name }),
    });
    const body = toSourceView(view);
    deps.validate("WorkflowSourceView", body);
    return c.json(body, 201);
  });

  app.get("/api/workflow-sources", async (c: Context) => {
    const service = sources();
    if (service instanceof Response) return service;
    const body = { items: service.listSources().map(toSourceView), nextCursor: null };
    deps.validate("WorkflowSourceListResponse", body);
    return c.json(body);
  });

  app.get("/api/workflow-sources/:sourceId", async (c: Context) => {
    const service = sources();
    if (service instanceof Response) return service;
    const body = toSourceView(service.getSource(routeParam(c, "sourceId")));
    deps.validate("WorkflowSourceView", body);
    return c.json(body);
  });

  app.put("/api/workflow-sources/:sourceId/relink", async (c: Context) => {
    const service = sources();
    if (service instanceof Response) return service;
    const raw = await readJsonObject(c, { maxBytes: MAX_JSON_BYTES });
    const parsed = relinkWorkflowSourceRequestSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json(errorBody("E_VALIDATION", "Relink-workflow-source body is invalid."), 400);
    }
    const body = toSourceView(service.relinkSource(routeParam(c, "sourceId"), parsed.data.path));
    deps.validate("WorkflowSourceView", body);
    return c.json(body);
  });

  app.delete("/api/workflow-sources/:sourceId", async (c: Context) => {
    const service = sources();
    if (service instanceof Response) return service;
    service.removeSource(routeParam(c, "sourceId"));
    return c.body(null, 204);
  });

  app.get("/api/projects/:pid/workflow-sources", async (c: Context) => {
    const service = sources();
    if (service instanceof Response) return service;
    const found = await project(routeParam(c, "pid"));
    if (found instanceof Response) return found;
    const body = {
      items: service.listBindings(found.id).map(toBindingView),
      nextCursor: null,
    };
    deps.validate("ProjectWorkflowSourceListResponse", body);
    return c.json(body);
  });

  app.post("/api/projects/:pid/workflow-sources", async (c: Context) => {
    const service = sources();
    if (service instanceof Response) return service;
    const found = await project(routeParam(c, "pid"));
    if (found instanceof Response) return found;
    const raw = await readJsonObject(c, { maxBytes: MAX_JSON_BYTES });
    const parsed = attachWorkflowSourceRequestSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json(errorBody("E_VALIDATION", "Attach-workflow-source body is invalid."), 400);
    }
    const binding = service.attachToProject(toProject(found), {
      sourceId: parsed.data.sourceId,
      alias: parsed.data.alias,
      ...(parsed.data.editMode === undefined ? {} : { editMode: parsed.data.editMode }),
      ...(parsed.data.enabled === undefined ? {} : { enabled: parsed.data.enabled }),
    });
    const body = toBindingView(binding);
    deps.validate("ProjectWorkflowSourceView", body);
    return c.json(body, 201);
  });

  app.get("/api/projects/:pid/workflow-sources/:bindingId", async (c: Context) => {
    const service = sources();
    if (service instanceof Response) return service;
    const found = await project(routeParam(c, "pid"));
    if (found instanceof Response) return found;
    const body = toBindingView(service.getBinding(found.id, routeParam(c, "bindingId")));
    deps.validate("ProjectWorkflowSourceView", body);
    return c.json(body);
  });

  app.patch("/api/projects/:pid/workflow-sources/:bindingId", async (c: Context) => {
    const service = sources();
    if (service instanceof Response) return service;
    const found = await project(routeParam(c, "pid"));
    if (found instanceof Response) return found;
    const raw = await readJsonObject(c, { maxBytes: MAX_JSON_BYTES });
    const parsed = updateWorkflowSourceBindingRequestSchema.safeParse(raw);
    if (!parsed.success || Object.keys(parsed.data).length === 0) {
      return c.json(
        errorBody("E_VALIDATION", "Update-workflow-source-binding body is invalid."),
        400,
      );
    }
    const body = toBindingView(
      service.updateBinding(found.id, routeParam(c, "bindingId"), parsed.data),
    );
    deps.validate("ProjectWorkflowSourceView", body);
    return c.json(body);
  });

  app.delete("/api/projects/:pid/workflow-sources/:bindingId", async (c: Context) => {
    const service = sources();
    if (service instanceof Response) return service;
    const found = await project(routeParam(c, "pid"));
    if (found instanceof Response) return found;
    await service.detachFromProject(toProject(found), routeParam(c, "bindingId"));
    return c.body(null, 204);
  });
}
