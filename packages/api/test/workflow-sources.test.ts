import type { WorkflowFile } from "@devchestra/schema";
import { describe, expect, it } from "vitest";
import {
  ApiClient,
  workflowGroupsDocumentSchema,
  workflowSourceManifestSchema,
} from "../src/index.js";

const RUN_ID = "01ARZ3NDEKTSV4RRFFQ69G5FAV";

const WORKFLOW: WorkflowFile = {
  schemaVersion: 1,
  id: "demo",
  name: "Demo",
  graph: {
    nodes: [
      { id: "start", type: "start", name: "Inputs", params: [] },
      { id: "end", type: "end", name: "Done", status: "success", result: "{}" },
    ],
    edges: [{ id: "e1", from: "start", to: "end" }],
  },
};

const VALIDATION = {
  ok: true,
  errors: [],
  warnings: [],
  requires: {
    clis: ["fake"],
    tiers: [],
    networkNodes: [],
    shellCommands: [],
    projectWriteNodes: [],
    worktreeNodes: [],
    providers: [],
    envVars: [],
    irreversibleApprovals: [],
    budget: {},
  },
};

const DOCUMENT = {
  workflow: WORKFLOW,
  text: `${JSON.stringify(WORKFLOW, null, 2)}\n`,
  etag: "abc123",
  relativeFile: "workflows/demo.json",
  validation: VALIDATION,
  sourceBindingId: "wfsb_team",
  workflowSourceId: "wfs_team",
  sourceAlias: "team",
  editMode: "read-only",
  sourceKind: "local-checkout",
};

const SOURCE_VIEW = {
  id: "wfs_team",
  kind: "local-checkout",
  name: "Team",
  canonicalRoot: "/work/team",
  missing: false,
  health: "ok",
  manifest: { version: 1, workflowsDir: "workflows", bundlePaths: ["workflows", "scripts"] },
  workflowsDir: "workflows",
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
};

const BINDING_VIEW = {
  bindingId: "wfsb_team",
  projectId: "p1",
  sourceId: "wfs_team",
  kind: "local-checkout",
  alias: "team",
  enabled: true,
  editMode: "editable",
  isDefault: false,
  layoutRevision: 2,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_001,
};

const RUN_SUMMARY = {
  id: RUN_ID,
  projectId: "p1",
  projectName: "Product",
  workflowId: "demo",
  workflowName: "Demo",
  sourceBindingId: "wfsb_team",
  workflowSourceId: "wfs_team",
  workflowRelativePath: "workflows/demo.json",
  sourceAlias: "team",
  sourceBundleDigest: "digest",
  sourceSnapshotId: "revision",
  runNumber: 1,
  kind: "run",
  status: "queued",
  createdAt: 1_700_000_000_000,
  startedAt: null,
  endedAt: null,
  pauseReason: null,
  costUsd: 0,
  tokens: 0,
  activeMs: 0,
};

interface Call {
  url: string;
  init: RequestInit;
}

function response(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "X-DevChestra-Api": "1", ...headers },
  });
}

function makeClient(factory: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const call: Call = { url, init: init ?? {} };
    calls.push(call);
    return factory(call);
  }) as unknown as typeof fetch;
  return { client: new ApiClient({ baseUrl: "http://127.0.0.1:4821", fetch: fetchImpl }), calls };
}

function last(calls: Call[]): Call {
  const call = calls.at(-1);
  if (call === undefined) throw new Error("fetch was not called");
  return call;
}

function header(call: Call, name: string): string | null {
  return new Headers(call.init.headers).get(name);
}

describe("workflow source API DTOs and client", () => {
  it("validates source manifests strictly", () => {
    expect(
      workflowSourceManifestSchema.safeParse({
        version: 1,
        workflowsDir: "workflows",
        bundlePaths: ["workflows", "scripts"],
      }).success,
    ).toBe(true);
    expect(
      workflowSourceManifestSchema.safeParse({
        version: 1,
        workflowsDir: "workflows",
        bundlePaths: ["."],
      }).success,
    ).toBe(true);
    for (const manifest of [
      { version: 1, workflowsDir: "workflows", bundlePaths: ["scripts"] },
      { version: 1, workflowsDir: "workflows", bundlePaths: ["workflows", "Workflows"] },
      { version: 1, workflowsDir: "workflows", bundlePaths: ["workflows", ".git"] },
      { version: 1, workflowsDir: ".git", bundlePaths: [".git"] },
      { version: 1, workflowsDir: "workflows", bundlePaths: [] },
      { version: 1, workflowsDir: "../workflows", bundlePaths: ["workflows"] },
      { version: 1, workflowsDir: "/workflows", bundlePaths: ["/workflows"] },
      { version: 1, workflowsDir: "workflows", bundlePaths: ["workflows"], extra: 1 },
    ]) {
      expect(
        workflowSourceManifestSchema.safeParse(manifest).success,
        JSON.stringify(manifest),
      ).toBe(false);
    }
  });

  it("accepts source-prefixed group membership keys but reserves builtin:", () => {
    const document = {
      version: 1,
      groups: [{ id: "grp_0123456789abcdef01234567", name: "Review" }],
      memberships: {
        review: "grp_0123456789abcdef01234567",
        "wfsb_team:review": "grp_0123456789abcdef01234567",
      },
    };
    expect(workflowGroupsDocumentSchema.safeParse(document).success).toBe(true);
    expect(
      workflowGroupsDocumentSchema.safeParse({
        ...document,
        memberships: { "builtin:review": document.groups[0]?.id },
      }).success,
    ).toBe(false);
  });

  it("forwards explicit sourceBindingId on all source-aware workflow calls", async () => {
    const { client, calls } = makeClient((call) => {
      const url = new URL(call.url);
      if (url.pathname.endsWith("/workflows") && call.init.method === "GET") {
        return response({ items: [], nextCursor: null });
      }
      if (url.pathname.endsWith("/runs") && call.init.method === "POST") {
        return response({ runId: RUN_ID, duplicate: false, status: "queued" }, 202);
      }
      if (call.init.method === "DELETE") return response(null, 204);
      if (call.init.method === "POST" && url.pathname.endsWith("/validate")) {
        return response({ validation: VALIDATION });
      }
      return response(DOCUMENT, call.init.method === "POST" ? 201 : 200, {
        ETag: '"abc123"',
      });
    });

    await client.listWorkflows("p1", { cursor: "c", limit: 5, sourceBindingId: "wfsb_team" });
    expect(new URL(last(calls).url).searchParams.get("sourceBindingId")).toBe("wfsb_team");
    await client.listWorkflows("p1", {}, { sourceBindingId: "wfsb_option" });
    expect(new URL(last(calls).url).searchParams.get("sourceBindingId")).toBe("wfsb_option");

    await client.createWorkflow(
      "p1",
      { name: "Demo", id: "demo" },
      { sourceBindingId: "wfsb_team" },
    );
    expect(new URL(last(calls).url).searchParams.get("sourceBindingId")).toBe("wfsb_team");
    expect(header(last(calls), "X-DevChestra-Csrf")).toBe("1");

    await client.getWorkflow("p1", "demo", { sourceBindingId: "wfsb_team" });
    expect(new URL(last(calls).url).pathname).toBe("/api/projects/p1/workflows/demo");
    expect(new URL(last(calls).url).searchParams.get("sourceBindingId")).toBe("wfsb_team");

    await client.saveWorkflow("p1", "demo", { workflow: WORKFLOW }, "abc123", {
      sourceBindingId: "wfsb_team",
    });
    expect(new URL(last(calls).url).searchParams.get("sourceBindingId")).toBe("wfsb_team");
    expect(header(last(calls), "If-Match")).toBe('"abc123"');

    await client.deleteWorkflow("p1", "demo", "abc123", { sourceBindingId: "wfsb_team" });
    expect(new URL(last(calls).url).searchParams.get("sourceBindingId")).toBe("wfsb_team");

    await client.validateWorkflow(
      "p1",
      "demo",
      { workflow: WORKFLOW },
      { sourceBindingId: "wfsb_team" },
    );
    expect(new URL(last(calls).url).pathname).toBe("/api/projects/p1/workflows/demo/validate");
    expect(new URL(last(calls).url).searchParams.get("sourceBindingId")).toBe("wfsb_team");

    await client.startWorkflowRun(
      "p1",
      "demo",
      { params: {}, etag: "abc123" },
      { sourceBindingId: "wfsb_team", idempotencyKey: "start-1" },
    );
    expect(new URL(last(calls).url).pathname).toBe("/api/projects/p1/workflows/demo/runs");
    expect(new URL(last(calls).url).searchParams.get("sourceBindingId")).toBe("wfsb_team");
    expect(header(last(calls), "Idempotency-Key")).toBe("start-1");
  });

  it("calls workflow-source CRUD endpoints and parses source-aware run DTOs", async () => {
    const { client, calls } = makeClient((call) => {
      const method = call.init.method ?? "GET";
      const url = new URL(call.url);
      if (method === "DELETE") return response(null, 204);
      if (method === "GET" && url.pathname === "/api/workflow-sources") {
        return response({ items: [SOURCE_VIEW], nextCursor: null });
      }
      if (method === "GET" && url.pathname === "/api/projects/p1/workflow-sources") {
        return response({ items: [BINDING_VIEW], nextCursor: null });
      }
      if (method === "GET" && url.pathname.endsWith("/workflow-sources")) {
        return response({ items: [BINDING_VIEW], nextCursor: null });
      }
      if (method === "GET" && url.pathname.startsWith("/api/workflow-sources/")) {
        return response(SOURCE_VIEW);
      }
      if (method === "GET" && url.pathname.startsWith("/api/projects/p1/workflow-sources/")) {
        return response(BINDING_VIEW);
      }
      if (method === "GET" && url.pathname === "/api/runs") {
        return response({ items: [RUN_SUMMARY], nextCursor: null });
      }
      if (method === "GET" && url.pathname.endsWith("/run-summaries")) {
        return response({ items: [RUN_SUMMARY], nextCursor: null });
      }
      if (method === "POST" && url.pathname.endsWith("/archive-runs")) {
        return response({ ok: true });
      }
      if (method === "PUT") return response(SOURCE_VIEW);
      if (method === "POST")
        return response(url.pathname === "/api/workflow-sources" ? SOURCE_VIEW : BINDING_VIEW, 201);
      return response(BINDING_VIEW);
    });

    await expect(
      client.registerWorkflowSource({ path: "/work/team", name: "Team" }),
    ).resolves.toMatchObject({
      id: "wfs_team",
    });
    expect(last(calls).init.method).toBe("POST");
    await client.listWorkflowSources();
    await client.getWorkflowSource("wfs_team");
    expect(new URL(last(calls).url).pathname).toBe("/api/workflow-sources/wfs_team");
    await client.relinkWorkflowSource("wfs_team", { path: "/work/team2" });
    expect(last(calls).init.method).toBe("PUT");
    expect(new URL(last(calls).url).pathname).toBe("/api/workflow-sources/wfs_team/relink");
    await client.removeWorkflowSource("wfs_team");
    expect(last(calls).init.method).toBe("DELETE");

    await expect(client.listProjectWorkflowSources("p1")).resolves.toMatchObject({
      items: [expect.objectContaining({ bindingId: "wfsb_team" })],
    });
    await client.attachWorkflowSource("p1", {
      sourceId: "wfs_team",
      alias: "team",
      editMode: "read-only",
    });
    expect(new URL(last(calls).url).pathname).toBe("/api/projects/p1/workflow-sources");
    await client.getProjectWorkflowSource("p1", "wfsb_team");
    await client.updateProjectWorkflowSource("p1", "wfsb_team", {
      alias: "automation",
      enabled: false,
      editMode: "editable",
      isDefault: true,
    });
    expect(last(calls).init.method).toBe("PATCH");
    expect(new URL(last(calls).url).pathname).toBe("/api/projects/p1/workflow-sources/wfsb_team");
    await client.detachWorkflowSource("p1", "wfsb_team");
    expect(last(calls).init.method).toBe("DELETE");

    await client.listRuns({ project: "p1", workflow: "demo", sourceBindingId: "wfsb_team" });
    expect(new URL(last(calls).url).searchParams.get("sourceBindingId")).toBe("wfsb_team");
    const runs = await client.listRuns({ project: "p1", sourceBindingId: "wfsb_team" });
    expect(runs.items[0]).toMatchObject({
      sourceBindingId: "wfsb_team",
      workflowSourceId: "wfs_team",
      workflowRelativePath: "workflows/demo.json",
      sourceAlias: "team",
      sourceBundleDigest: "digest",
      sourceSnapshotId: "revision",
    });
    const summaries = await client.projectRunSummaries("p1", { sourceBindingId: "wfsb_team" });
    expect(new URL(last(calls).url).searchParams.get("sourceBindingId")).toBe("wfsb_team");
    expect(summaries.items[0]?.sourceBindingId).toBe("wfsb_team");
    await client.archiveWorkflowRuns("p1", "demo", { sourceBindingId: "wfsb_team" });
    expect(new URL(last(calls).url).searchParams.get("sourceBindingId")).toBe("wfsb_team");
    expect(header(last(calls), "X-DevChestra-Csrf")).toBe("1");
  });
});
