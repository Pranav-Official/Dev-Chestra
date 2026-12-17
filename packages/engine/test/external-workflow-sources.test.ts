import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAdapterRegistry } from "@devchestra/adapters";
import { DevChestraError, err, ok, type Path, type RunId } from "@devchestra/core";
import { openStore, type Store } from "@devchestra/store";
import {
  acquireScratch,
  finalizeScratch,
  prepareRunWorkspace,
  releaseScratch,
} from "@devchestra/workspaces";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkflowBundleService } from "../../server/dist/index.js";
import { createEngine } from "../src/engine.js";
import { freezeWorkflowBundle } from "../src/freeze.js";
import type { Engine, WorkspacePort } from "../src/types.js";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const fakeBin = join(repoRoot, "tools/fake-agent/dist/main.js");
const shim = join(repoRoot, "packages/mcp/dist/bin/shim.js");

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function shellWorkflow(
  id: string,
  options: { approval?: boolean; childId?: string; script?: string } = {},
): Record<string, unknown> {
  const nodes: Record<string, unknown>[] = [
    { id: "start", type: "start", name: "Start", params: [] },
  ];
  const edges: Record<string, unknown>[] = [];
  const link = (from: string, to: string): void => {
    edges.push({ id: `e${edges.length + 1}`, from, to });
  };
  let previous = "start";
  if (options.approval === true) {
    nodes.push({
      id: "gate",
      type: "approval",
      name: "Gate",
      message: "Approve?",
      irreversible: false,
    });
    link(previous, "gate");
    previous = "gate";
  }
  if (options.childId !== undefined) {
    nodes.push({
      id: "call",
      type: "workflow",
      name: "Call",
      workflowId: options.childId,
      inputs: {},
    });
    link(previous, "call");
    previous = "call";
  } else {
    nodes.push({
      id: "s1",
      type: "shell",
      name: "Run script",
      command: options.script ?? 'bash "$DEVCHESTRA_WORKFLOW_DIR/scripts/check.sh"',
      timeoutMin: 5,
    });
    link(previous, "s1");
    previous = "s1";
  }
  nodes.push({
    id: "end",
    type: "end",
    name: "End",
    status: "success",
    result: options.childId !== undefined ? "call" : "{}",
  });
  link(previous, "end");
  return { schemaVersion: 1, id, name: id, graph: { nodes, edges } };
}

function agentWorkflow(id: string, promptFile: string): Record<string, unknown> {
  return {
    schemaVersion: 1,
    id,
    name: id,
    graph: {
      nodes: [
        { id: "start", type: "start", name: "Start", params: [] },
        {
          id: "agent",
          type: "agent",
          name: "Agent",
          cli: "fake",
          promptFile,
          permissions: {
            network: false,
            write: [],
            shell: true,
            shellPolicy: { allow: ["true"], timeoutSec: 5, maxOutputBytes: 4096 },
          },
          output: {
            type: "object",
            properties: { message: { type: "string" } },
            required: ["message"],
            additionalProperties: false,
          },
        },
        { id: "end", type: "end", name: "End", status: "success", result: '{"message": "ok"}' },
      ],
      edges: [
        { id: "e1", from: "start", to: "agent" },
        { id: "e2", from: "agent", to: "end" },
      ],
    },
  };
}

interface Harness {
  base: string;
  project: string;
  sourceRoot: string;
  dataDir: string;
  store: Store;
  bindingId: string;
  sourceId: string;
  service: WorkflowBundleService;
  engineFor: (extra?: { adapters?: ReturnType<typeof createAdapterRegistry> }) => Engine;
  workspacePort: WorkspacePort;
  gatewayScopes: unknown[];
}

function writeSource(sourceRoot: string, rel: string, content: string): void {
  const absolute = join(sourceRoot, ...rel.split("/"));
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content);
}

function makeHarness(options: { rootLayout?: boolean } = {}): Harness {
  const base = mkdtempSync(join(tmpdir(), "devchestra-external-engine-"));
  const project = join(base, "product");
  const sourceRoot = join(base, "workflow-source");
  const dataDir = join(base, "data");
  mkdirSync(project, { recursive: true });
  mkdirSync(sourceRoot, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  git(project, "init", "-q");
  git(project, "config", "user.email", "devchestra@test.invalid");
  git(project, "config", "user.name", "DevChestra Test");
  writeFileSync(join(project, "committed.txt"), "product\n");
  git(project, "add", "committed.txt");
  git(project, "commit", "-qm", "initial");

  writeSource(
    sourceRoot,
    "devchestra-source.json",
    JSON.stringify({
      version: 1,
      workflowsDir: "workflows",
      bundlePaths: options.rootLayout === true ? ["."] : ["workflows", "scripts", "prompts"],
    }),
  );
  writeSource(
    sourceRoot,
    "workflows/root.json",
    JSON.stringify(shellWorkflow("root", { childId: "child" })),
  );
  writeSource(
    sourceRoot,
    "workflows/gated.json",
    JSON.stringify(shellWorkflow("gated", { approval: true, childId: "child" })),
  );
  writeSource(sourceRoot, "workflows/child.json", JSON.stringify(shellWorkflow("child")));
  writeSource(sourceRoot, "workflows/quick.json", JSON.stringify(shellWorkflow("quick")));
  writeSource(
    sourceRoot,
    "workflows/prompted.json",
    JSON.stringify(agentWorkflow("prompted", "prompts/reviewer.md")),
  );
  writeSource(sourceRoot, "prompts/reviewer.md", "Review the product.\n");
  writeSource(sourceRoot, "scripts/marker.txt", "bundle-marker-v1\n");
  writeSource(
    sourceRoot,
    "scripts/check.sh",
    `#!/usr/bin/env bash
set -eu
printf 'cwd=%s\\n' "$(pwd)"
printf 'workspace=%s\\n' "$DEVCHESTRA_WORKSPACE_DIR"
printf 'workflow=%s\\n' "$DEVCHESTRA_WORKFLOW_DIR"
printf 'data=%s\\n' "$DEVCHESTRA_RUN_DATA_DIR"
cat "$DEVCHESTRA_WORKFLOW_DIR/scripts/marker.txt"
printf 'scratch\\n' > "$DEVCHESTRA_RUN_DATA_DIR/child-scratch.txt"
printf 'product-proof\\n' > "$DEVCHESTRA_WORKSPACE_DIR/product-proof.txt"
`,
  );

  const store = openStore({ file: join(dataDir, "devchestra.db") });
  const canonicalProject = realpathSync.native(project);
  const canonicalSource = realpathSync.native(sourceRoot);
  const canonicalData = realpathSync.native(dataDir);
  store.projects.ensure({ id: "p1", name: "Product", path: canonicalProject, kind: "git" });
  const source = store.workflowSources.register({
    canonicalRoot: canonicalSource,
    name: "team",
    id: "wfs_test",
  });
  const binding = store.workflowSources.attach({
    projectId: "p1",
    sourceId: source.id,
    alias: "automation",
  });
  const service = new WorkflowBundleService({ dataDir: canonicalData, store });
  const workspacePort: WorkspacePort = {
    prepare: prepareRunWorkspace,
    acquire: acquireScratch,
    finalize: finalizeScratch,
    release: releaseScratch,
  };
  const gatewayScopes: unknown[] = [];
  const engineFor: Harness["engineFor"] = (extra = {}) =>
    createEngine({
      store,
      adapters: extra.adapters ?? createAdapterRegistry({ ids: [] }),
      workspaces: workspacePort,
      gateway: {
        url: "http://127.0.0.1:1",
        issue(scope: unknown) {
          gatewayScopes.push(scope);
          return { token: "unused-token-123", revoke: () => undefined };
        },
      } as never,
      dataDir: canonicalData,
      nodeBin: process.execPath,
      mcpShimEntry: shim,
      env: { ...process.env, DEVCHESTRA_ALLOW_FAKE: "1" },
      workflowAssets: service.assetPort(),
    });
  cleanups.push(() => {
    store.close();
    rmSync(base, { recursive: true, force: true });
  });
  return {
    base,
    project: canonicalProject,
    sourceRoot: canonicalSource,
    dataDir: canonicalData,
    store,
    bindingId: binding.id,
    sourceId: source.id,
    service,
    engineFor,
    workspacePort,
    gatewayScopes,
  };
}

async function prepare(h: Harness, workflowId: string) {
  return h.service.prepareExecution({
    sourceRoot: h.sourceRoot,
    workflowId,
    bindingId: h.bindingId,
    sourceId: h.sourceId,
    alias: "automation",
    projectKind: "git",
  });
}

function launchInput(
  h: Harness,
  prepared: Awaited<ReturnType<typeof prepare>>,
  extra: Record<string, unknown> = {},
) {
  return {
    projectId: "p1",
    workflowId: prepared.root.id,
    snapshot: prepared.root.normalized,
    snapshotRaw: prepared.root.text,
    params: {},
    workspace: { mode: "new-worktree" as const },
    workflowDependencies: prepared.dependencies,
    sourceBindingId: h.bindingId,
    sourceProvenance: prepared.provenance,
    ...extra,
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("condition timed out");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function outputStdout(store: Store, runId: string, path: string): string {
  const output = store.outputs.get({ runId: runId as never, path: path as Path, attempt: 1 });
  return String((output?.json as { stdout?: string } | undefined)?.stdout ?? "");
}

function childRun(store: Store) {
  return store.runs.list({ projectId: "p1" }).items.find((run) => run.workflowId === "child");
}

describe("external workflow execution integration", () => {
  it("runs a child workflow with frozen assets, product worktree cwd, runtime env and inherited provenance", async () => {
    const h = makeHarness({ rootLayout: true });
    const prepared = await prepare(h, "root");
    const engine = h.engineFor();
    await engine.start();
    const launched = await engine.launch(launchInput(h, prepared));
    expect(launched.ok).toBe(true);
    if (!launched.ok) throw launched.error;
    const outcome = await launched.value.completion;
    expect(outcome.status).toBe("succeeded");

    const rootRun = h.store.runs.get(launched.value.runId as RunId);
    expect(rootRun).toMatchObject({
      sourceBindingId: h.bindingId,
      workflowSourceId: h.sourceId,
      workflowRelativePath: "workflows/root.json",
      sourceAlias: "automation",
      sourceBundleDigest: prepared.bundleDigest,
      sourceSnapshotId: prepared.executionRevision,
    });
    expect(h.store.workflowBundles.get(prepared.bundleDigest)?.executionRevision).toBe(
      prepared.executionRevision,
    );
    expect(h.store.workflowBundles.referencedDigests()).toContain(prepared.bundleDigest);

    const child = childRun(h.store);
    expect(child).toBeDefined();
    if (child === undefined) throw new Error("child run missing");
    const childRecord = h.store.runs.get(child.id);
    expect(childRecord).toMatchObject({
      workflowId: "child",
      sourceBindingId: h.bindingId,
      workflowSourceId: h.sourceId,
      workflowRelativePath: "workflows/child.json",
      sourceAlias: "automation",
      sourceBundleDigest: prepared.bundleDigest,
      sourceSnapshotId: prepared.executionRevision,
    });
    expect(childRecord?.workflowHash).not.toBe(rootRun?.workflowHash);

    const stdout = outputStdout(h.store, child.id, "s1");
    expect(stdout).toContain("bundle-marker-v1");
    const values = Object.fromEntries(
      stdout
        .split("\n")
        .filter((line) => line.includes("="))
        .map((line) => {
          const index = line.indexOf("=");
          return [line.slice(0, index), line.slice(index + 1)];
        }),
    );
    expect(values.cwd).toBe(values.workspace);
    expect(values.workspace?.startsWith(h.dataDir)).toBe(true);
    expect(values.workspace).not.toBe(h.project);
    expect(values.workflow?.startsWith(join(h.dataDir, "workflow-assets", "runs"))).toBe(true);
    expect(values.data).toBe(join(h.dataDir, "runs", child.id, "data"));
    expect(existsSync(join(values.workspace as string, "product-proof.txt"))).toBe(true);
    expect(git(h.project, "status", "--porcelain")).toBe("");
    await engine.stop();
  }, 30_000);

  it("resumes a paused run and its child after the source checkout is edited and deleted", async () => {
    const h = makeHarness();
    const prepared = await prepare(h, "gated");
    const engine = h.engineFor();
    await engine.start();
    const launched = await engine.launch(launchInput(h, prepared));
    expect(launched.ok).toBe(true);
    if (!launched.ok) throw launched.error;
    const runId = launched.value.runId;
    await waitFor(
      () => h.store.view.get(runId as never).executions.gate?.status === "waiting_approval",
    );
    const pending = h.store.approvals.listPending({ runId: runId as never })[0];
    const gate = h.store.executions.get(runId as never, "gate" as Path);
    expect(pending).toBeDefined();
    expect(gate).not.toBeNull();
    await engine.stop();

    // The source checkout changes and then disappears while the run is paused.
    writeSource(h.sourceRoot, "scripts/marker.txt", "bundle-marker-v2\n");
    writeSource(
      h.sourceRoot,
      "workflows/child.json",
      JSON.stringify(shellWorkflow("child", { script: "echo LIVE-SOURCE-RAN" })),
    );
    rmSync(h.sourceRoot, { recursive: true, force: true });
    h.store.approvals.resolve({
      identity: {
        runId: runId as never,
        path: "gate" as Path,
        attempt: gate!.attempt,
        generation: gate!.generation,
      },
      requestId: pending!.requestId,
      decision: "approve",
      by: "tester",
    });

    const resumed = h.engineFor();
    await resumed.start();
    await waitFor(() => h.store.runs.get(runId as RunId)?.status === "succeeded");
    const child = childRun(h.store);
    expect(child).toBeDefined();
    const stdout = outputStdout(h.store, child!.id, "s1");
    expect(stdout).toContain("bundle-marker-v1");
    expect(stdout).not.toContain("bundle-marker-v2");
    expect(stdout).not.toContain("LIVE-SOURCE-RAN");
    expect(h.store.runs.get(child!.id)?.sourceBundleDigest).toBe(prepared.bundleDigest);
    expect(h.store.runs.get(child!.id)?.workflowRelativePath).toBe("workflows/child.json");
    await resumed.stop();
  }, 30_000);

  it("fails a paused run explicitly when its retained bundle is missing or corrupt", async () => {
    const h = makeHarness();
    const prepared = await prepare(h, "gated");
    const engine = h.engineFor();
    await engine.start();
    const launched = await engine.launch(launchInput(h, prepared));
    expect(launched.ok).toBe(true);
    if (!launched.ok) throw launched.error;
    const runId = launched.value.runId;
    await waitFor(
      () => h.store.view.get(runId as never).executions.gate?.status === "waiting_approval",
    );
    const pending = h.store.approvals.listPending({ runId: runId as never })[0]!;
    const gate = h.store.executions.get(runId as never, "gate" as Path)!;
    await engine.stop();

    rmSync(join(h.dataDir, "workflow-bundles", prepared.bundleDigest), {
      recursive: true,
      force: true,
    });
    h.store.approvals.resolve({
      identity: {
        runId: runId as never,
        path: "gate" as Path,
        attempt: gate.attempt,
        generation: gate.generation,
      },
      requestId: pending.requestId,
      decision: "approve",
      by: "tester",
    });

    const resumed = h.engineFor();
    await resumed.start();
    await waitFor(() => {
      const status = h.store.runs.get(runId as RunId)?.status;
      return status === "failed" || status === "succeeded";
    });
    expect(h.store.runs.get(runId as RunId)?.status).toBe("failed");
    expect(h.store.runs.get(runId as RunId)?.status).not.toBe("succeeded");
    expect(childRun(h.store)).toBeUndefined();
    const view = h.store.view.get(runId as never);
    expect(view.errors.at(-1)?.message).toMatch(/Frozen workflow bundle is missing/u);
    await resumed.stop();
  }, 30_000);

  it("enforces idempotency over binding and execution revision, and rejects cross-source child refs", async () => {
    const h = makeHarness();
    const prepared = await prepare(h, "quick");
    const engine = h.engineFor();
    await engine.start();
    const idempotency = { scope: "p1", key: "ext-key", fingerprint: "base-fingerprint" };
    const first = await engine.launch(launchInput(h, prepared, { idempotency }));
    expect(first.ok).toBe(true);
    if (!first.ok) throw first.error;
    expect((await first.value.completion).status).toBe("succeeded");

    const replay = await engine.launch(launchInput(h, prepared, { idempotency }));
    expect(replay.ok).toBe(true);
    if (!replay.ok) throw replay.error;
    expect(replay.value.duplicate).toBe(true);
    expect(replay.value.runId).toBe(first.value.runId);
    const runsAfterReplay = h.store.runs.list({ projectId: "p1" }).items.length;

    const conflict = await engine.launch(
      launchInput(h, prepared, {
        idempotency,
        sourceProvenance: {
          ...prepared.provenance,
          executionRevision: `${prepared.executionRevision}-alt`,
        },
      }),
    );
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.error.code).toBe("E_CONFLICT");
    expect(h.store.runs.list({ projectId: "p1" }).items.length).toBe(runsAfterReplay);

    const crossSourceSnapshot = shellWorkflow("cross", { childId: "other:child" });
    const rejected = await engine.launch({
      projectId: "p1",
      workflowId: "cross",
      snapshot: crossSourceSnapshot,
      snapshotRaw: JSON.stringify(crossSourceSnapshot),
      params: {},
      workspace: { mode: "project" },
      workflowDependencies: {},
      sourceBindingId: h.bindingId,
      sourceProvenance: { ...prepared.provenance, workflowId: "cross" },
    });
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.error.code).toBe("E_WORKFLOW_INVALID");

    const resolver = vi.fn(async (_projectId: string, id: string) =>
      ok({ id, normalized: shellWorkflow(id), hash: "h", text: "{}" }),
    );
    await expect(
      freezeWorkflowBundle({
        projectId: "p1",
        rootWorkflowId: "root",
        rootSnapshot: shellWorkflow("root", { childId: "other:child" }),
        resolver: { resolve: resolver },
        sourceAlias: "automation",
      }),
    ).rejects.toThrow(/Cross-source workflow call/u);
    await expect(
      freezeWorkflowBundle({
        projectId: "p1",
        rootWorkflowId: "root",
        rootSnapshot: shellWorkflow("root", { childId: "automation:child" }),
        resolver: { resolve: resolver },
        sourceAlias: "automation",
      }),
    ).resolves.toMatchObject({ bundle: { child: { id: "child" } } });
    expect(resolver).toHaveBeenCalledTimes(1);
    await engine.stop();
  }, 30_000);

  it("passes runtime env and frozen bundle read access to agent requests and gateway shell scopes", async () => {
    const h = makeHarness();
    const prepared = await prepare(h, "prompted");
    const requests: {
      env: Record<string, string>;
      extraReadDirs: string[];
      prompt: string;
    }[] = [];
    const base = createAdapterRegistry({
      ids: ["fake"],
      fakeAgentBin: fakeBin,
      fakeScript: [],
    }).get("fake");
    const adapter = {
      ...base,
      plan: (request: Parameters<typeof base.plan>[0]) => {
        requests.push({
          env: request.env,
          extraReadDirs: request.permissions.extraReadDirs,
          prompt: request.prompt,
        });
        return err(new DevChestraError("E_CLI_CRASH", "captured plan"));
      },
    };
    const adapters = {
      ids: () => ["fake"],
      has: (id: unknown) => id === "fake",
      get: () => adapter,
    };
    const engine = h.engineFor({ adapters: adapters as never });
    await engine.start();
    const launched = await engine.launch(launchInput(h, prepared));
    expect(launched.ok).toBe(true);
    if (!launched.ok) throw launched.error;
    const outcome = await launched.value.completion;
    expect(outcome.status).toBe("failed");
    expect(requests).toHaveLength(1);
    const request = requests[0]!;
    const runId = launched.value.runId;
    expect(request.env.DEVCHESTRA_WORKSPACE_DIR?.startsWith(h.dataDir)).toBe(true);
    expect(request.env.DEVCHESTRA_WORKFLOW_DIR).toBe(
      join(h.dataDir, "workflow-assets", "runs", runId),
    );
    expect(request.env.DEVCHESTRA_RUN_DATA_DIR).toBe(join(h.dataDir, "runs", runId, "data"));
    expect(request.extraReadDirs).toEqual([request.env.DEVCHESTRA_WORKFLOW_DIR]);
    expect(request.prompt).toContain("Review the product.");
    const scope = h.gatewayScopes.at(-1) as {
      shell?: { env?: Record<string, string> };
    };
    expect(scope.shell?.env?.DEVCHESTRA_WORKFLOW_DIR).toBe(request.env.DEVCHESTRA_WORKFLOW_DIR);
    expect(scope.shell?.env?.DEVCHESTRA_WORKSPACE_DIR).toBe(request.env.DEVCHESTRA_WORKSPACE_DIR);
    expect(scope.shell?.env?.DEVCHESTRA_RUN_DATA_DIR).toBe(request.env.DEVCHESTRA_RUN_DATA_DIR);
    expect(git(h.project, "status", "--porcelain")).toBe("");
    await engine.stop();
  }, 30_000);

  it("captures root-declared Git checkouts without .git metadata", async () => {
    const h = makeHarness({ rootLayout: true });
    git(h.sourceRoot, "init", "-q");
    git(h.sourceRoot, "config", "user.email", "devchestra@test.invalid");
    git(h.sourceRoot, "config", "user.name", "DevChestra Test");
    git(h.sourceRoot, "add", "-A");
    git(h.sourceRoot, "commit", "-qm", "source");
    const captured = await h.service.captureSource(h.sourceRoot);
    expect(captured.files.some((file) => file.entry.path.startsWith(".git"))).toBe(false);
    expect(readFileSync(join(h.sourceRoot, "scripts", "marker.txt"), "utf8")).toContain(
      "bundle-marker-v1",
    );
  });
});
