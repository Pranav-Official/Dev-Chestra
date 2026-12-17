import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunId, Path as RunPath } from "@devchestra/core";
import type { WorkflowFile } from "@devchestra/schema";
import { openStore, type Store } from "@devchestra/store";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type BrowserRunControllerPort,
  createStoreQueryPort,
  type RunningBrowserServer,
  type StartRunCommand,
  type StartRunResponse,
  startBrowserServer,
} from "../src/index.js";

const TOKEN = "s".repeat(43);
const RUN_ID = "01ARZ3NDEKTSV4RRFFQ69G5FAV" as RunId;

let root: string;
let dataDir: string;
let projectDir: string;
let projectDir2: string;
let sourceDir: string;
let store: Store;
let server: RunningBrowserServer;
let cookie: string;
let started: StartRunCommand[];

function promptWorkflow(id: string, promptFile: string): WorkflowFile {
  return {
    schemaVersion: 1,
    id,
    name: "Prompted",
    graph: {
      nodes: [
        { id: "start", type: "start", name: "Start", params: [] },
        {
          id: "agent",
          type: "agent",
          name: "Agent",
          cli: "codex",
          promptFile,
          output: {
            type: "object",
            properties: { message: { type: "string" } },
            required: ["message"],
            additionalProperties: false,
          },
          permissions: { network: false, write: [] },
          workspace: { mode: "scratch" },
        },
        { id: "end", type: "end", name: "End", status: "success", result: "agent" },
      ],
      edges: [
        { id: "e1", from: "start", to: "agent" },
        { id: "e2", from: "agent", to: "end" },
      ],
    },
  };
}

function fakeController(): BrowserRunControllerPort {
  return {
    startRun: (input): StartRunResponse => {
      started.push(input);
      return { runId: RUN_ID, duplicate: false, status: "queued" };
    },
    cancelRun: () => ({ runId: RUN_ID, status: "cancelled" }),
    resumeRun: () => ({ runId: RUN_ID, status: "running" }),
    resolveApproval: () => ({
      runId: RUN_ID,
      path: "approval" as RunPath,
      decision: "approve",
      note: null,
      by: "user",
      duplicate: false,
      status: "running",
      eventId: 1,
    }),
  };
}

function headers(mutation = false): Record<string, string> {
  return {
    Cookie: cookie,
    ...(mutation ? { "Content-Type": "application/json", "X-DevChestra-Csrf": "1" } : {}),
  };
}

async function json<T>(
  method: string,
  path: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; headers: Headers; body: T }> {
  const response = await fetch(`${server.url}${path}`, {
    method,
    headers: { ...headers(method !== "GET"), ...extraHeaders },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    body: (text === "" ? null : JSON.parse(text)) as T,
  };
}

function writeSourceWorkflow(workflow: WorkflowFile): void {
  writeFileSync(
    join(sourceDir, "workflows", `${workflow.id}.json`),
    JSON.stringify(workflow, null, 2),
  );
}

async function registerAndAttach(
  projectId = "p1",
  alias = "team",
): Promise<{ sourceId: string; bindingId: string }> {
  const registered = await json<{ id: string }>("POST", "/api/workflow-sources", {
    path: sourceDir,
    name: "Team",
  });
  expect(registered.status).toBe(201);
  const attached = await json<{ bindingId: string }>(
    "POST",
    `/api/projects/${projectId}/workflow-sources`,
    { sourceId: registered.body.id, alias },
  );
  expect(attached.status).toBe(201);
  return { sourceId: registered.body.id, bindingId: attached.body.bindingId };
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "devchestra-source-http-"));
  dataDir = join(root, "data");
  projectDir = join(root, "product");
  projectDir2 = join(root, "product2");
  sourceDir = join(root, "team-source");
  for (const dir of [
    dataDir,
    projectDir,
    projectDir2,
    join(sourceDir, "workflows"),
    join(sourceDir, "prompts"),
    join(sourceDir, "scripts"),
  ]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(
    join(sourceDir, "devchestra-source.json"),
    JSON.stringify({
      version: 1,
      workflowsDir: "workflows",
      bundlePaths: ["workflows", "prompts", "scripts"],
    }),
  );
  writeSourceWorkflow(promptWorkflow("prompted", "prompts/reviewer.md"));
  writeFileSync(join(sourceDir, "prompts", "reviewer.md"), "Review carefully.");
  writeFileSync(join(sourceDir, "scripts", "review.sh"), "#!/bin/sh\necho review\n");
  store = openStore({ file: join(dataDir, "devchestra.db") });
  store.projects.ensure({ id: "p1", name: "Product", path: projectDir, kind: "folder" });
  store.projects.ensure({ id: "p2", name: "Product 2", path: projectDir2, kind: "git" });
  started = [];
  server = await startBrowserServer({
    dataDir,
    store: createStoreQueryPort(store),
    controller: fakeController(),
    sessionToken: TOKEN,
    instanceId: "workflow-sources-http",
    version: "0.1.0-test",
    port: 0,
    validateResponses: true,
  });
  const bootstrap = await fetch(`${server.url}/?t=${TOKEN}`, { redirect: "manual" });
  cookie = bootstrap.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
});

afterEach(async () => {
  await server.close();
  try {
    store.close();
  } catch {
    // already closed
  }
  rmSync(root, { recursive: true, force: true });
});

describe("workflow-source HTTP routes", () => {
  it("requires session/CSRF, registers, relinks, attaches across projects and detaches", async () => {
    const unauth = await fetch(`${server.url}/api/workflow-sources`);
    expect(unauth.status).toBe(401);
    const noCsrf = await fetch(`${server.url}/api/workflow-sources`, {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ path: sourceDir }),
    });
    expect(noCsrf.status).toBeGreaterThanOrEqual(400);

    const badBody = await json<{ error: { code: string } }>("POST", "/api/workflow-sources", {
      path: 7,
    });
    expect(badBody.status).toBe(400);
    expect(badBody.body.error.code).toBe("E_VALIDATION");
    const overlap = await json<{ error: { code: string } }>("POST", "/api/workflow-sources", {
      path: dataDir,
    });
    expect(overlap.status).toBe(403);
    expect(overlap.body.error.code).toBe("E_FORBIDDEN");

    const registered = await json<{
      id: string;
      name: string;
      canonicalRoot: string;
      health: string;
      manifest: { workflowsDir: string; bundlePaths: string[] };
      workflowsDir: string;
    }>("POST", "/api/workflow-sources", { path: sourceDir, name: "Team" });
    expect(registered.status).toBe(201);
    expect(registered.body).toMatchObject({
      name: "Team",
      canonicalRoot: sourceDir,
      health: "ok",
      workflowsDir: "workflows",
      manifest: {
        version: 1,
        workflowsDir: "workflows",
        bundlePaths: ["workflows", "prompts", "scripts"],
      },
    });
    const sourceId = registered.body.id;

    const list = await json<{ items: Array<{ id: string }>; nextCursor: null }>(
      "GET",
      "/api/workflow-sources",
    );
    expect(list.status).toBe(200);
    expect(list.body.items.map((item) => item.id)).toEqual([sourceId]);
    const fetched = await json<{ id: string }>("GET", `/api/workflow-sources/${sourceId}`);
    expect(fetched.status).toBe(200);
    expect(fetched.body.id).toBe(sourceId);
    const unknown = await json<{ error: { code: string } }>(
      "GET",
      "/api/workflow-sources/wfs_missing",
    );
    expect(unknown.status).toBe(404);

    const moved = join(root, "team-source-moved");
    renameSync(sourceDir, moved);
    const movedView = await json<{ health: string; missing: boolean }>(
      "GET",
      `/api/workflow-sources/${sourceId}`,
    );
    expect(movedView.body).toMatchObject({ health: "missing", missing: true });
    const relink = await json<{ canonicalRoot: string; health: string; id: string }>(
      "PUT",
      `/api/workflow-sources/${sourceId}/relink`,
      { path: moved },
    );
    expect(relink.status).toBe(200);
    expect(relink.body).toMatchObject({ id: sourceId, canonicalRoot: moved, health: "ok" });

    const attach = await json<{
      bindingId: string;
      kind: string;
      alias: string;
      isDefault: boolean;
    }>("POST", "/api/projects/p1/workflow-sources", { sourceId, alias: "team" });
    expect(attach.status).toBe(201);
    expect(attach.body).toMatchObject({ kind: "local-checkout", alias: "team", isDefault: false });
    const bindingId = attach.body.bindingId;
    const attachP2 = await json<{ bindingId: string }>(
      "POST",
      "/api/projects/p2/workflow-sources",
      { sourceId, alias: "team" },
    );
    expect(attachP2.status).toBe(201);
    expect(attachP2.body.bindingId).not.toBe(bindingId);
    const duplicateAlias = await json<{ error: { code: string } }>(
      "POST",
      "/api/projects/p1/workflow-sources",
      { sourceId, alias: "team" },
    );
    expect(duplicateAlias.status).toBe(409);
    const reserved = await json<{ error: { code: string } }>(
      "POST",
      "/api/projects/p1/workflow-sources",
      { sourceId, alias: "builtin" },
    );
    expect(reserved.status).toBe(400);

    const bindings = await json<{ items: Array<{ bindingId: string; kind: string }> }>(
      "GET",
      "/api/projects/p1/workflow-sources",
    );
    expect(bindings.body.items.map((item) => item.kind)).toEqual(["builtin", "local-checkout"]);
    const builtinBinding = bindings.body.items[0];
    if (builtinBinding === undefined) throw new Error("missing builtin binding");
    const getBuiltin = await json<{ kind: string }>(
      "GET",
      `/api/projects/p1/workflow-sources/${builtinBinding.bindingId}`,
    );
    expect(getBuiltin.body.kind).toBe("builtin");
    const getSetup = await json<{ bindingId: string }>(
      "GET",
      `/api/projects/p1/workflow-sources/${bindingId}`,
    );
    expect(getSetup.body.bindingId).toBe(bindingId);

    const patched = await json<{ bindingId: string; alias: string; editMode: string }>(
      "PATCH",
      `/api/projects/p1/workflow-sources/${bindingId}`,
      { alias: "automation", editMode: "read-only", isDefault: true },
    );
    expect(patched.status).toBe(200);
    expect(patched.body).toMatchObject({
      bindingId,
      alias: "automation",
      editMode: "read-only",
      isDefault: true,
    });
    const emptyPatch = await json<{ error: { code: string } }>(
      "PATCH",
      `/api/projects/p1/workflow-sources/${bindingId}`,
      {},
    );
    expect(emptyPatch.status).toBe(400);
    const builtinPatch = await json<{ error: { code: string } }>(
      "PATCH",
      `/api/projects/p1/workflow-sources/${builtinBinding.bindingId}`,
      { alias: "nope" },
    );
    expect(builtinPatch.status).toBe(409);
    const builtinDetach = await json<{ error: { code: string } }>(
      "DELETE",
      `/api/projects/p1/workflow-sources/${builtinBinding.bindingId}`,
    );
    expect(builtinDetach.status).toBe(409);
    expect(
      (
        await json<{ error: { code: string } }>(
          "PATCH",
          `/api/projects/p1/workflow-sources/${builtinBinding.bindingId}`,
          { isDefault: true },
        )
      ).status,
    ).toBe(200);

    // Detach P1 binding, reattach a second source, detach P2 then remove source.
    const detachP1 = await json<null>("DELETE", `/api/projects/p1/workflow-sources/${bindingId}`);
    expect(detachP1.status).toBe(204);
    expect(
      (
        await json<{ error: { code: string } }>(
          "GET",
          `/api/projects/p1/workflow-sources/${bindingId}`,
        )
      ).status,
    ).toBe(404);
    const attachAgain = await json<{ bindingId: string }>(
      "POST",
      "/api/projects/p1/workflow-sources",
      { sourceId, alias: "automation" },
    );
    expect(attachAgain.status).toBe(201);
    const removeAttached = await json<{ error: { code: string } }>(
      "DELETE",
      `/api/workflow-sources/${sourceId}`,
    );
    expect(removeAttached.status).toBe(409);
    for (const [pid, id] of [
      ["p1", attachAgain.body.bindingId],
      ["p2", attachP2.body.bindingId],
    ] as const) {
      expect(
        (await json<null>("DELETE", `/api/projects/${pid}/workflow-sources/${id}`)).status,
      ).toBe(204);
    }
    expect((await json<null>("DELETE", `/api/workflow-sources/${sourceId}`)).status).toBe(204);
    expect((await json<unknown>("GET", `/api/workflow-sources/${sourceId}`)).status).toBe(404);
  });

  it("separates source-aware workflow CRUD, validation, read-only/disabled and group memberships", async () => {
    const { bindingId } = await registerAndAttach();

    const builtin = await json<{
      workflow: { id: string; name: string };
      etag: string;
      relativeFile: string;
      sourceKind: string;
      sourceBindingId: string | null;
    }>("POST", "/api/projects/p1/workflows", {
      name: "Review",
      id: "review",
      template: "linear-fake",
    });
    expect(builtin.status).toBe(201);
    expect(builtin.body).toMatchObject({
      relativeFile: ".devchestra/workflows/review.json",
      sourceKind: "builtin",
      sourceBindingId: null,
    });

    const external = await json<{
      workflow: { id: string; name: string };
      etag: string;
      relativeFile: string;
      sourceKind: string;
      sourceBindingId: string;
      workflowSourceId: string;
      sourceAlias: string;
      editMode: string;
    }>("POST", `/api/projects/p1/workflows?sourceBindingId=${bindingId}`, {
      name: "Review",
      id: "review",
      template: "linear-fake",
    });
    expect(external.status).toBe(201);
    expect(external.body).toMatchObject({
      relativeFile: "workflows/review.json",
      sourceKind: "local-checkout",
      sourceBindingId: bindingId,
      sourceAlias: "team",
      editMode: "editable",
    });
    expect(external.body.workflowSourceId.startsWith("wfs_")).toBe(true);
    expect(JSON.parse(readFileSync(join(sourceDir, "workflows", "review.json"), "utf8")).name).toBe(
      "Review",
    );

    const builtinList = await json<{ items: Array<{ id: string; sourceKind: string }> }>(
      "GET",
      "/api/projects/p1/workflows",
    );
    expect(builtinList.body.items.map((item) => `${item.id}:${item.sourceKind}`)).toEqual([
      "review:builtin",
    ]);
    const externalList = await json<{ items: Array<{ id: string; sourceBindingId: string }> }>(
      "GET",
      `/api/projects/p1/workflows?sourceBindingId=${bindingId}`,
    );
    expect(externalList.body.items.map((item) => item.id).sort()).toEqual(["prompted", "review"]);
    expect(externalList.body.items.every((item) => item.sourceBindingId === bindingId)).toBe(true);
    expect(
      (await json<unknown>("GET", "/api/projects/p1/workflows?sourceBindingId=wfsb_missing"))
        .status,
    ).toBe(404);
    // Cross-project binding id is not visible.
    const p2Binding = (
      await json<{ bindingId: string }>("POST", "/api/projects/p2/workflow-sources", {
        sourceId: (
          await json<{ items: Array<{ id: string }> }>("GET", "/api/workflow-sources")
        ).body.items[0]?.id,
        alias: "team",
      })
    ).body.bindingId;
    expect(
      (await json<unknown>("GET", `/api/projects/p1/workflows?sourceBindingId=${p2Binding}`))
        .status,
    ).toBe(404);

    const validated = await json<{ validation: { ok: boolean } }>(
      "POST",
      `/api/projects/p1/workflows/review/validate?sourceBindingId=${bindingId}`,
      { workflow: external.body.workflow },
    );
    expect(validated.status).toBe(200);
    expect(validated.body.validation.ok).toBe(true);

    const saved = await json<{
      workflow: { name: string };
      etag: string;
      sourceBindingId: string;
    }>(
      "PUT",
      `/api/projects/p1/workflows/review?sourceBindingId=${bindingId}`,
      { workflow: { ...external.body.workflow, name: "External Renamed" } },
      { "If-Match": `"${external.body.etag}"` },
    );
    expect(saved.status).toBe(200);
    expect(saved.body.workflow.name).toBe("External Renamed");
    expect(saved.headers.get("etag")).toBe(`"${saved.body.etag}"`);
    const stale = await json<{ error: { code: string; details: { currentEtag: string } } }>(
      "PUT",
      `/api/projects/p1/workflows/review?sourceBindingId=${bindingId}`,
      { workflow: external.body.workflow },
      { "If-Match": `"${"0".repeat(64)}"` },
    );
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe("E_CONFLICT");
    expect(stale.body.error.details.currentEtag).toBe(saved.body.etag);
    const builtinFetched = await json<{ workflow: { name: string }; sourceKind: string }>(
      "GET",
      "/api/projects/p1/workflows/review",
    );
    expect(builtinFetched.body.workflow.name).toBe("Review");
    expect(builtinFetched.body.sourceKind).toBe("builtin");

    // Read-only rejects writes but allows reads.
    await json("PATCH", `/api/projects/p1/workflow-sources/${bindingId}`, {
      editMode: "read-only",
    });
    const readOnlySave = await json<{ error: { code: string } }>(
      "PUT",
      `/api/projects/p1/workflows/review?sourceBindingId=${bindingId}`,
      { workflow: saved.body.workflow },
      { "If-Match": `"${saved.body.etag}"` },
    );
    expect(readOnlySave.status).toBe(403);
    expect(readOnlySave.body.error.code).toBe("E_FORBIDDEN");
    expect(
      (await json("GET", `/api/projects/p1/workflows/review?sourceBindingId=${bindingId}`)).status,
    ).toBe(200);
    await json("PATCH", `/api/projects/p1/workflow-sources/${bindingId}`, {
      editMode: "editable",
      enabled: false,
    });
    const disabledSave = await json<{ error: { code: string } }>(
      "PUT",
      `/api/projects/p1/workflows/review?sourceBindingId=${bindingId}`,
      { workflow: saved.body.workflow },
      { "If-Match": `"${saved.body.etag}"` },
    );
    expect(disabledSave.status).toBe(409);
    expect(disabledSave.body.error.code).toBe("E_CONFLICT");
    expect(
      (
        await json<{ error: { code: string } }>(
          "POST",
          `/api/projects/p1/workflows/review/runs?sourceBindingId=${bindingId}`,
          { params: {}, etag: saved.body.etag },
        )
      ).status,
    ).toBe(409);
    expect(
      (await json("GET", `/api/projects/p1/workflows/review?sourceBindingId=${bindingId}`)).status,
    ).toBe(200);
    await json("PATCH", `/api/projects/p1/workflow-sources/${bindingId}`, { enabled: true });

    // Groups accept both bare built-in and binding-prefixed keys, reject unknown keys.
    const groupsPath = "/api/projects/p1/workflow-groups";
    const initialGroups = await json<{
      document: { version: 1; groups: unknown[]; memberships: Record<string, string> };
      etag: string;
    }>("GET", groupsPath);
    const groupId = "grp_0123456789abcdef01234567";
    const groupDoc = {
      ...initialGroups.body.document,
      groups: [{ id: groupId, name: "Review" }],
      memberships: { review: groupId, [`${bindingId}:review`]: groupId },
    };
    const savedGroups = await json<{ document: typeof groupDoc; etag: string }>(
      "PUT",
      groupsPath,
      groupDoc,
      { "If-Match": `"${initialGroups.body.etag}"` },
    );
    expect(savedGroups.status).toBe(200);
    expect(Object.keys(savedGroups.body.document.memberships).sort()).toEqual(
      ["review", `${bindingId}:review`].sort(),
    );
    const unknownGroup = await json<{ error: { code: string } }>(
      "PUT",
      groupsPath,
      {
        ...groupDoc,
        memberships: { ...groupDoc.memberships, [`${bindingId}:missing`]: groupId },
      },
      { "If-Match": `"${savedGroups.body.etag}"` },
    );
    expect(unknownGroup.status).toBe(404);

    // Deleting the external workflow removes only its prefixed membership key.
    const deletedExternal = await json<null>(
      "DELETE",
      `/api/projects/p1/workflows/review?sourceBindingId=${bindingId}`,
      undefined,
      { "If-Match": `"${saved.body.etag}"` },
    );
    expect(deletedExternal.status).toBe(204);
    const afterDeleteGroups = await json<{
      document: { memberships: Record<string, string> };
    }>("GET", groupsPath);
    expect(afterDeleteGroups.body.document.memberships).toEqual({ review: groupId });
    expect(
      (await json("GET", `/api/projects/p1/workflows/review?sourceBindingId=${bindingId}`)).status,
    ).toBe(404);
    expect((await json("GET", "/api/projects/p1/workflows/review")).status).toBe(200);
  });

  it("freezes external run assets and serves source-aware history, summaries and archive routes", async () => {
    const { sourceId, bindingId } = await registerAndAttach();
    const doc = await json<{ workflow: WorkflowFile; etag: string; sourceBindingId: string }>(
      "GET",
      `/api/projects/p1/workflows/prompted?sourceBindingId=${bindingId}`,
    );
    expect(doc.status).toBe(200);
    expect(doc.body.sourceBindingId).toBe(bindingId);

    const runResponse = await json<{ runId: string; duplicate: boolean; status: string }>(
      "POST",
      `/api/projects/p1/workflows/prompted/runs?sourceBindingId=${bindingId}`,
      { params: {}, etag: doc.body.etag },
    );
    expect(runResponse.status).toBe(202);
    expect(started).toHaveLength(1);
    const firstStart = started[0];
    if (firstStart === undefined) throw new Error("missing start command");
    expect(firstStart.workflowFile).toBe("workflows/prompted.json");
    expect(JSON.stringify(firstStart.snapshot)).toContain("Review carefully.");
    expect(firstStart.sourceBindingId).toBe(bindingId);
    expect(firstStart.sourceProvenance).toMatchObject({
      sourceBindingId: bindingId,
      workflowId: "prompted",
      workflowSourceId: sourceId,
      sourceAlias: "team",
      layoutVersion: 1,
      workflowRelativePath: "workflows/prompted.json",
    });
    const firstDigest = firstStart.sourceProvenance?.bundleDigest ?? "";
    const firstRevision = firstStart.sourceProvenance?.executionRevision ?? "";
    expect(firstDigest).toMatch(/^[0-9a-f]{64}$/u);
    expect(firstRevision).toMatch(/^[0-9a-f]{64}$/u);
    expect(firstStart.workflowDependencies).toBeDefined();
    const canonicalManifest = join(dataDir, "workflow-bundles", firstDigest, "manifest.json");
    const manifest = JSON.parse(readFileSync(canonicalManifest, "utf8")) as {
      files: Array<{ path: string }>;
    };
    expect(manifest.files.map((file) => file.path)).toEqual(
      expect.arrayContaining([
        "workflows/prompted.json",
        "prompts/reviewer.md",
        "scripts/review.sh",
      ]),
    );
    expect(store.workflowBundles.get(firstDigest)?.executionRevision).toBe(firstRevision);

    // Script/prompt-only edits change the frozen bundle/execution revision.
    writeFileSync(join(sourceDir, "prompts", "reviewer.md"), "Review very carefully.");
    const secondRun = await json<{ runId: string }>(
      "POST",
      `/api/projects/p1/workflows/prompted/runs?sourceBindingId=${bindingId}`,
      { params: {}, etag: doc.body.etag },
    );
    expect(secondRun.status).toBe(202);
    const secondStart = started[1];
    if (secondStart === undefined) throw new Error("missing second start command");
    expect(JSON.stringify(secondStart.snapshot)).toContain("Review very carefully.");
    expect(secondStart.sourceProvenance?.bundleDigest).not.toBe(firstDigest);
    expect(secondStart.sourceProvenance?.executionRevision).not.toBe(firstRevision);

    // Built-in run route never carries external provenance.
    const builtin = await json<{ workflow: WorkflowFile; etag: string }>(
      "POST",
      "/api/projects/p1/workflows",
      { name: "Builtin Run", id: "builtin-run", template: "linear-fake" },
    );
    const builtinRun = await json<{ runId: string }>(
      "POST",
      "/api/projects/p1/workflows/builtin-run/runs",
      { params: {}, etag: builtin.body.etag },
    );
    expect(builtinRun.status).toBe(202);
    const builtinStart = started[2];
    expect(builtinStart?.sourceProvenance).toBeUndefined();
    expect(builtinStart?.sourceBindingId).toBeUndefined();

    // History and summaries separate the same bare workflow id by binding.
    const finish = (runId: RunId) =>
      store.events.append(runId, [
        { runId, path: "" as RunPath, type: "run.cancelled", actor: "user", payload: {} },
      ]);
    const runIds = {
      builtinReview: store.runs.create({
        projectId: "p1",
        workflowId: "review",
        workflowHash: "h",
        snapshot: { id: "review", name: "Review" },
        snapshotRaw: "{}",
      }).runId,
      externalReview: store.runs.create({
        projectId: "p1",
        workflowId: "review",
        workflowHash: "h",
        snapshot: { id: "review", name: "Review" },
        snapshotRaw: "{}",
        source: {
          sourceBindingId: bindingId,
          workflowSourceId: sourceId,
          workflowRelativePath: "workflows/review.json",
          sourceAlias: "team",
          bundleDigest: firstDigest,
          snapshotId: firstRevision,
        },
      }).runId,
    };
    for (const id of Object.values(runIds)) finish(id);

    const allRuns = await json<{ items: Array<{ id: string }> }>("GET", "/api/runs?limit=50");
    expect(allRuns.body.items.map((item) => item.id)).toEqual(
      expect.arrayContaining([runIds.builtinReview, runIds.externalReview]),
    );
    const externalRuns = await json<{
      items: Array<{ id: string; sourceBindingId: string; workflowSourceId: string }>;
    }>("GET", `/api/runs?project=p1&workflow=review&sourceBindingId=${bindingId}&limit=50`);
    expect(externalRuns.body.items.map((item) => item.id)).toEqual([runIds.externalReview]);
    expect(externalRuns.body.items[0]).toMatchObject({
      sourceBindingId: bindingId,
      workflowSourceId: sourceId,
    });
    const builtinRuns = await json<{ items: Array<{ id: string }> }>(
      "GET",
      "/api/runs?project=p1&workflow=review&sourceBindingId=builtin&limit=50",
    );
    expect(builtinRuns.body.items.map((item) => item.id)).toEqual([runIds.builtinReview]);

    const externalSummaries = await json<{
      items: Array<{ id: string; sourceBindingId: string | null }>;
    }>("GET", `/api/projects/p1/run-summaries?sourceBindingId=${bindingId}`);
    expect(externalSummaries.status).toBe(200);
    expect(externalSummaries.body.items.map((item) => item.id)).toEqual([runIds.externalReview]);
    const allSummaries = await json<{ items: Array<{ id: string; workflowId: string }> }>(
      "GET",
      "/api/projects/p1/run-summaries",
    );
    expect(allSummaries.body.items.filter((item) => item.workflowId === "review")).toHaveLength(2);

    const archiveExternal = await json<{ ok: true }>(
      "POST",
      `/api/projects/p1/workflows/review/archive-runs?sourceBindingId=${bindingId}`,
      {},
    );
    expect(archiveExternal.status).toBe(200);
    const archived = await json<{ items: Array<{ id: string }> }>(
      "GET",
      "/api/runs?archived=true&limit=50",
    );
    expect(archived.body.items.map((item) => item.id)).toEqual([runIds.externalReview]);
    const active = await json<{ items: Array<{ id: string }> }>(
      "GET",
      "/api/runs?project=p1&workflow=review&limit=50",
    );
    expect(active.body.items.map((item) => item.id)).toEqual([runIds.builtinReview]);
    expect(
      (
        await json<{ error: { code: string } }>(
          "POST",
          `/api/projects/p1/workflows/review/archive-runs?sourceBindingId=${"x".repeat(129)}`,
        )
      ).status,
    ).toBe(400);
  });
});
