import { createHmac } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DevChestraError as CoreDevChestraError, FakeClock } from "@devchestra/core";
import { openStore, type Store } from "@devchestra/store";
import type { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type BrowserPollPorts,
  type BrowserRunControllerPort,
  type BrowserWebhookPorts,
  type BrowserWorkspacePort,
  createBrowserApp,
  createStoreQueryPort,
  DevChestraError,
  type PollProbeCommand,
  PollScheduler,
  WorkflowBundleService,
} from "../src/index.js";

const TOKEN = "e".repeat(43);
const PORT = 51_779;
const HOST = `127.0.0.1:${PORT}`;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const COOKIE = `devchestra_session=${TOKEN}`;
const PROJECT_ID = "proj-source-triggers";
const NOW = Date.UTC(2026, 0, 1);
const VALID_BODY = JSON.stringify({ issue: { title: "Crash on start" } });

type WebhookCommand = Parameters<BrowserWebhookPorts["runs"]["launch"]>[0];
type PollLaunchCommand = Parameters<BrowserPollPorts["runs"]["launch"]>[0];

interface Res {
  status: number;
  text: string;
  json: unknown;
}

interface Setup {
  app: Hono;
  store: Store;
  clock: FakeClock;
  projectPath: string;
  sourceDir: string;
  dataDir: string;
  bindingId: string;
  sourceId: string;
  bundles: WorkflowBundleService;
  scheduler: PollScheduler;
  webhookLaunches: WebhookCommand[];
  pollLaunches: PollLaunchCommand[];
  probes: PollProbeCommand[];
  probeScript: Array<{ kind: "shell"; stdout: string; exitCode: number }>;
  close: () => void;
}

const setups: Setup[] = [];

function writeSourceFile(root: string, rel: string, content: string): void {
  const path = join(root, ...rel.split("/"));
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content, "utf8");
}

function hookWorkflow(id: string, childId?: string): Record<string, unknown> {
  return {
    schemaVersion: 1,
    id,
    name: `Hook ${id}`,
    graph: {
      nodes: [
        {
          id: "start",
          type: "start",
          name: "Start",
          params: [{ name: "title", type: "string", required: true }],
          webhook: { enabled: true, paramMapping: { title: "body.issue.title" } },
        },
        ...(childId === undefined
          ? []
          : [{ id: "call", type: "workflow", name: "Call", workflowId: childId, inputs: {} }]),
        {
          id: "done",
          type: "end",
          name: "Done",
          status: "success",
          result: childId === undefined ? "{}" : "call",
        },
      ],
      edges:
        childId === undefined
          ? [{ id: "e1", from: "start", to: "done" }]
          : [
              { id: "e1", from: "start", to: "call" },
              { id: "e2", from: "call", to: "done" },
            ],
    },
  };
}

function childWorkflow(id: string, name: string): Record<string, unknown> {
  return {
    schemaVersion: 1,
    id,
    name,
    graph: {
      nodes: [
        { id: "start", type: "start", name: "Start", params: [] },
        { id: "done", type: "end", name: "Done", status: "success", result: "{}" },
      ],
      edges: [{ id: "e1", from: "start", to: "done" }],
    },
  };
}

function pollWorkflow(id: string): Record<string, unknown> {
  return {
    schemaVersion: 1,
    id,
    name: `Poll ${id}`,
    graph: {
      nodes: [
        {
          id: "start",
          type: "start",
          name: "Start",
          params: [
            { name: "pr", type: "number", required: true },
            { name: "title", type: "string", required: false, default: "none" },
          ],
          polling: {
            enabled: true,
            probe: { id: "probe", type: "shell", name: "Poll probe", command: "gh pr list" },
          },
        },
        { id: "done", type: "end", name: "Done", status: "success", result: "{}" },
      ],
      edges: [{ id: "e1", from: "start", to: "done" }],
    },
  };
}

function runSource(provenance: {
  sourceBindingId: string;
  workflowSourceId?: string | null;
  sourceAlias?: string | null;
  workflowRelativePath?: string | null;
  bundleDigest: string;
  executionRevision: string;
}) {
  return {
    sourceBindingId: provenance.sourceBindingId,
    workflowSourceId: provenance.workflowSourceId ?? null,
    workflowRelativePath: provenance.workflowRelativePath ?? null,
    sourceAlias: provenance.sourceAlias ?? null,
    bundleDigest: provenance.bundleDigest,
    snapshotId: provenance.executionRevision,
  };
}

async function setup(): Promise<Setup> {
  const root = mkdtempSync(join(tmpdir(), "devchestra-source-triggers-"));
  const projectPath = join(root, "product");
  const sourceDir = join(root, "team-automation");
  const dataDir = join(root, "data");
  mkdirSync(join(projectPath, ".devchestra", "workflows"), { recursive: true });
  mkdirSync(join(projectPath, ".git"), { recursive: true });
  for (const dir of [sourceDir, dataDir]) mkdirSync(dir, { recursive: true });
  writeSourceFile(
    sourceDir,
    "devchestra-source.json",
    JSON.stringify({
      version: 1,
      workflowsDir: "workflows",
      bundlePaths: ["workflows", "scripts", "prompts"],
    }),
  );
  writeSourceFile(
    sourceDir,
    "workflows/hooked.json",
    JSON.stringify(hookWorkflow("hooked", "child")),
  );
  writeSourceFile(
    sourceDir,
    "workflows/child.json",
    JSON.stringify(childWorkflow("child", "Child Old")),
  );
  writeSourceFile(sourceDir, "workflows/polled.json", JSON.stringify(pollWorkflow("polled")));
  writeSourceFile(sourceDir, "scripts/review.sh", "#!/bin/sh\necho frozen-v1\n");
  writeSourceFile(sourceDir, "prompts/reviewer.md", "Review carefully.\n");

  const clock = new FakeClock(NOW);
  const store = openStore({ file: join(dataDir, "devchestra.db"), clock });
  store.projects.ensure({ id: PROJECT_ID, name: "Product", path: projectPath, kind: "git" });

  const bundles = new WorkflowBundleService({ dataDir, store });
  const prepareArmed = async (input: {
    projectId: string;
    projectKind: "git" | "folder";
    workflowId: string;
    sourceBindingId: string;
    sourceId: string | null;
    alias: string | null;
    sourceRoot: string;
    publish: boolean;
  }) => {
    const prepared = await bundles.prepareExecution({
      sourceRoot: input.sourceRoot,
      workflowId: input.workflowId,
      bindingId: input.sourceBindingId,
      sourceId: input.sourceId,
      alias: input.alias,
      projectKind: input.projectKind,
      publish: input.publish,
    });
    return {
      snapshot: prepared.root.normalized,
      snapshotRaw: prepared.root.text,
      bundle: prepared.dependencies,
      bundleDigest: prepared.bundleDigest,
      executionRevision: prepared.executionRevision,
      provenance: prepared.provenance,
    };
  };

  const webhookLaunches: WebhookCommand[] = [];
  const pollLaunches: PollLaunchCommand[] = [];
  const probes: PollProbeCommand[] = [];
  const probeScript: Setup["probeScript"] = [];

  const webhooks: BrowserWebhookPorts = {
    store,
    runs: {
      async launch(input) {
        webhookLaunches.push(input);
        return store.tx(() => {
          const claim = store.webhooks.claimDelivery({
            hookId: input.delivery.hookId,
            deliveryId: input.delivery.deliveryId,
            fingerprint: input.delivery.fingerprint,
          });
          if (claim.kind === "duplicate") {
            return { runId: claim.runId, duplicate: true, completion: Promise.resolve() };
          }
          store.webhooks.assertArmedRevision(input.delivery.hookId, input.delivery.armedRevision);
          const made = store.runs.enqueue({
            projectId: input.projectId,
            workflowId: input.workflowId,
            workflowHash: "test-hash",
            snapshot: input.snapshot,
            snapshotRaw: input.snapshotRaw,
            params: input.params,
            workspace: { selection: input.workspace, projectRoot: projectPath },
            ...(input.sourceProvenance === undefined
              ? {}
              : { source: runSource(input.sourceProvenance) }),
          });
          store.webhooks.bindDelivery(input.delivery.hookId, claim.key, made.runId);
          return {
            runId: made.runId,
            duplicate: made.duplicate,
            completion: new Promise<unknown>(() => undefined),
          };
        });
      },
      pumpQueue: () => undefined,
    },
    freeze: {
      freeze: async () => ({}),
      prepareArmed,
    },
    bundles: {
      retain: (digest, ownerKind, ownerId) =>
        store.workflowBundles.retain(digest, ownerKind, ownerId),
      release: (digest, ownerKind, ownerId) =>
        store.workflowBundles.release(digest, ownerKind, ownerId),
    },
  };

  const polling: BrowserPollPorts = {
    store,
    runs: {
      async launch(input) {
        pollLaunches.push(input);
        const made = store.runs.enqueue({
          projectId: input.projectId,
          workflowId: input.workflowId,
          workflowHash: "test-hash",
          snapshot: input.snapshot,
          snapshotRaw: input.snapshotRaw,
          params: input.params,
          workspace: { selection: input.workspace, projectRoot: projectPath },
          ...(input.sourceProvenance === undefined
            ? {}
            : { source: runSource(input.sourceProvenance) }),
        });
        return {
          runId: made.runId,
          duplicate: made.duplicate,
          completion: new Promise<unknown>(() => undefined),
        };
      },
      async probe(input) {
        probes.push(input);
        const next = probeScript.shift() ?? { kind: "shell", stdout: "", exitCode: 0 };
        const made = store.runs.enqueue({
          projectId: input.projectId,
          workflowId: input.workflowId,
          workflowHash: "test-probe-hash",
          snapshot: input.snapshot,
          snapshotRaw: JSON.stringify(input.snapshot),
          kind: "poll_probe",
          workspace: { selection: { mode: "project" }, projectRoot: projectPath },
          ...(input.sourceProvenance === undefined
            ? {}
            : { source: runSource(input.sourceProvenance) }),
        });
        return { runId: made.runId, raw: next, durationMs: 1 };
      },
      pumpQueue: () => undefined,
    },
    freeze: {
      freeze: async () => ({}),
      prepareArmed,
    },
    bundles: {
      retain: (digest, ownerKind, ownerId) =>
        store.workflowBundles.retain(digest, ownerKind, ownerId),
      release: (digest, ownerKind, ownerId) =>
        store.workflowBundles.release(digest, ownerKind, ownerId),
    },
  };

  const workspaceService: BrowserWorkspacePort = {
    catalog: () => {
      throw new DevChestraError("E_NOT_SUPPORTED", "catalog is not used by trigger tests");
    },
    validate: (_root, selection) => selection,
  };

  const controller: BrowserRunControllerPort = {
    startRun: () => {
      throw new CoreDevChestraError("E_INTERNAL", "startRun is not used by trigger tests");
    },
    cancelRun: () => {
      throw new CoreDevChestraError("E_INTERNAL", "cancelRun is not used by trigger tests");
    },
    resumeRun: () => {
      throw new CoreDevChestraError("E_INTERNAL", "resumeRun is not used by trigger tests");
    },
    resolveApproval: () => {
      throw new CoreDevChestraError("E_INTERNAL", "resolveApproval is not used by trigger tests");
    },
  };

  const app = createBrowserApp({
    dataDir,
    store: createStoreQueryPort(store),
    controller,
    sessionToken: TOKEN,
    instanceId: "source-trigger-test",
    version: "0.1.0-test",
    port: PORT,
    validateResponses: true,
    now: () => clock.now(),
    workspaceService,
    webhooks,
    polling,
  });
  const scheduler = new PollScheduler({ ports: polling, now: () => clock.now() });

  const helper = {
    async registerAndAttach(): Promise<{ sourceId: string; bindingId: string }> {
      const sourceRes = await api(app, "POST", "/api/workflow-sources", {
        path: sourceDir,
        name: "Team automation",
      });
      expect(sourceRes.status).toBe(201);
      const sourceId = (sourceRes.json as { id: string }).id;
      const attachRes = await api(app, "POST", `/api/projects/${PROJECT_ID}/workflow-sources`, {
        sourceId,
        alias: "team",
      });
      expect(attachRes.status).toBe(201);
      return { sourceId, bindingId: (attachRes.json as { bindingId: string }).bindingId };
    },
  };
  // Register/attach through the app routes so the default source service and
  // its detach hook are the ones under test.
  const { sourceId, bindingId } = await helper.registerAndAttach();

  const result: Setup = {
    app,
    store,
    clock,
    projectPath,
    sourceDir,
    dataDir,
    bindingId,
    sourceId,
    bundles,
    scheduler,
    webhookLaunches,
    pollLaunches,
    probes,
    probeScript,
    close: () => {
      scheduler.stop();
      store.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
  setups.push(result);
  return result;
}

async function api(
  app: Hono,
  method: string,
  path: string,
  body?: unknown,
  extra: Record<string, string> = {},
): Promise<Res> {
  const mutation = method !== "GET";
  const response = await app.request(`${ORIGIN}${path}`, {
    method,
    headers: {
      Host: HOST,
      Cookie: COOKIE,
      ...(mutation ? { "Content-Type": "application/json", "X-DevChestra-Csrf": "1" } : {}),
      ...extra,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text) as unknown;
  } catch {
    json = null;
  }
  return { status: response.status, text, json };
}

async function deliver(
  setup: Setup,
  hookId: string,
  secret: string,
  deliveryId: string,
): Promise<Res> {
  const signature = createHmac("sha256", secret).update(VALID_BODY).digest("hex");
  const response = await setup.app.request(`${ORIGIN}/webhooks/${hookId}`, {
    method: "POST",
    headers: {
      Host: HOST,
      "Content-Type": "application/json",
      "x-hub-signature-256": `sha256=${signature}`,
      "x-github-delivery": deliveryId,
    },
    body: VALID_BODY,
  });
  const text = await response.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text) as unknown;
  } catch {
    json = null;
  }
  return { status: response.status, text, json };
}

function errorReason(res: Res): string | undefined {
  const details = (res.json as { error?: { details?: unknown } } | null)?.error?.details;
  if (typeof details !== "object" || details === null) return undefined;
  const reason = (details as { reason?: unknown }).reason;
  return typeof reason === "string" ? reason : undefined;
}

async function armWebhook(
  s: Setup,
  sourceBindingId?: string,
): Promise<{ hookId: string; secret: string; status: Record<string, unknown> }> {
  const query =
    sourceBindingId === undefined ? "" : `?sourceBindingId=${encodeURIComponent(sourceBindingId)}`;
  const res = await api(
    s.app,
    "POST",
    `/api/projects/${PROJECT_ID}/workflows/hooked/webhook/arm${query}`,
  );
  expect(res.status).toBe(200);
  const body = res.json as {
    status: Record<string, unknown> & { hookId: string };
    secret: string;
  };
  return { hookId: body.status.hookId, secret: body.secret, status: body.status };
}

let current: Setup;

beforeEach(async () => {
  current = await setup();
});

afterEach(() => {
  for (const setup of setups.splice(0)) setup.close();
});

describe("external workflow source webhook triggers", () => {
  it("freezes root/children/assets, keeps armed deliveries on the old revision until refresh, and retains run bundle references after detach", async () => {
    const setup = current;
    writeFileSync(
      join(setup.projectPath, ".devchestra", "workflows", "hooked.json"),
      JSON.stringify(hookWorkflow("hooked")),
    );
    const builtin = await armWebhook(setup);
    const builtinRevision = setup.store.webhooks.trigger(PROJECT_ID, "hooked")?.armedRevision;
    expect(builtinRevision).toBeTruthy();

    const armed = await armWebhook(setup, setup.bindingId);
    expect(armed.status.sourceBindingId).toBe(setup.bindingId);
    const runtime = setup.store.webhooks.runtimeFor(armed.hookId);
    expect(runtime?.sourceBindingId).toBe(setup.bindingId);
    const oldDigest = runtime?.bundleDigest ?? "";
    const oldRevision = runtime?.executionRevision ?? "";
    expect(oldDigest).toMatch(/^[0-9a-f]{64}$/u);
    expect(oldRevision).toMatch(/^[0-9a-f]{64}$/u);
    expect(runtime?.provenance).toMatchObject({
      sourceBindingId: setup.bindingId,
      workflowId: "hooked",
      workflowSourceId: setup.sourceId,
      sourceAlias: "team",
      bundleDigest: oldDigest,
      executionRevision: oldRevision,
      workflowRelativePath: "workflows/hooked.json",
    });
    expect(Object.keys(runtime?.bundle ?? {})).toEqual(["child"]);
    expect((runtime?.bundle as Record<string, { name?: string }> | undefined)?.child?.name).toBe(
      "Child Old",
    );
    expect(
      readFileSync(
        join(setup.dataDir, "workflow-bundles", oldDigest, "scripts", "review.sh"),
        "utf8",
      ),
    ).toContain("frozen-v1");

    // A script + child edit changes the live revision but not the armed row.
    writeSourceFile(setup.sourceDir, "scripts/review.sh", "#!/bin/sh\necho frozen-v2\n");
    writeSourceFile(
      setup.sourceDir,
      "workflows/child.json",
      JSON.stringify(childWorkflow("child", "Child New")),
    );
    const statusQuery = `?sourceBindingId=${encodeURIComponent(setup.bindingId)}`;
    const stale = await api(
      setup.app,
      "GET",
      `/api/projects/${PROJECT_ID}/workflows/hooked/webhook${statusQuery}`,
    );
    expect(stale.status).toBe(200);
    expect((stale.json as { state: string; sourceBindingId: string }).state).toBe("stale");
    expect((stale.json as { sourceBindingId: string }).sourceBindingId).toBe(setup.bindingId);

    // Deliveries accepted before refresh still run the armed root/child/bundle.
    const delivered = await deliver(setup, armed.hookId, armed.secret, "gh-old-1");
    expect(delivered.status).toBe(202);
    const oldRunId = (delivered.json as { runId: string }).runId;
    const firstLaunch = setup.webhookLaunches.at(-1);
    expect(firstLaunch?.sourceBindingId).toBe(setup.bindingId);
    expect(firstLaunch?.sourceProvenance).toMatchObject({
      sourceBindingId: setup.bindingId,
      bundleDigest: oldDigest,
      executionRevision: oldRevision,
      workflowRelativePath: "workflows/hooked.json",
    });
    expect(
      (firstLaunch?.workflowDependencies as Record<string, { name?: string }> | undefined)?.child
        ?.name,
    ).toBe("Child Old");
    const oldRun = setup.store.runs.get(oldRunId as never);
    expect(oldRun?.sourceBundleDigest).toBe(oldDigest);
    expect(oldRun?.workflowSourceId).toBe(setup.sourceId);
    expect(oldRun?.sourceAlias).toBe("team");
    expect(oldRun?.workflowRelativePath).toBe("workflows/hooked.json");
    expect(oldRun?.sourceSnapshotId).toBe(oldRevision);
    const oldRunEvents = await api(setup.app, "GET", `/api/runs/${oldRunId}/events?limit=20`);
    expect(oldRunEvents.status, oldRunEvents.text).toBe(200);
    const createdEvent = (
      oldRunEvents.json as {
        events: Array<{ type: string; payload: Record<string, unknown> }>;
      }
    ).events.find((event) => event.type === "run.created");
    expect(createdEvent?.payload).toMatchObject({
      sourceBindingId: setup.bindingId,
      workflowSourceId: setup.sourceId,
      workflowRelativePath: "workflows/hooked.json",
      sourceAlias: "team",
      sourceBundleDigest: oldDigest,
      sourceSnapshotId: oldRevision,
    });
    expect(setup.store.webhooks.trigger(PROJECT_ID, "hooked", setup.bindingId)).toMatchObject({
      armed: true,
      sourceBindingId: setup.bindingId,
      armedRevision: runtime?.armedRevision,
    });
    expect(setup.store.webhooks.trigger(PROJECT_ID, "hooked")?.armed).toBe(true);
    expect(setup.store.webhooks.trigger(PROJECT_ID, "hooked")?.armedRevision).toBe(builtinRevision);
    expect(builtin.hookId).not.toBe(armed.hookId);

    // Source-aware run history isolates identical bare workflow ids.
    const externalHistory = await api(
      setup.app,
      "GET",
      `/api/runs?project=${PROJECT_ID}&workflow=hooked&sourceBindingId=${encodeURIComponent(setup.bindingId)}`,
    );
    expect(externalHistory.status, externalHistory.text).toBe(200);
    expect(
      (externalHistory.json as { items: Array<{ id: string }> }).items.map((run) => run.id),
    ).toEqual([oldRunId]);
    const builtinHistory = await api(
      setup.app,
      "GET",
      `/api/runs?project=${PROJECT_ID}&workflow=hooked&sourceBindingId=builtin`,
    );
    expect((builtinHistory.json as { items: unknown[] }).items).toEqual([]);

    // A failed refresh keeps the previous working revision and records the error.
    writeSourceFile(setup.sourceDir, "workflows/hooked.json", "{not json");
    const failedRefresh = await api(
      setup.app,
      "POST",
      `/api/projects/${PROJECT_ID}/workflows/hooked/webhook/refresh?sourceBindingId=${encodeURIComponent(setup.bindingId)}`,
    );
    expect(failedRefresh.status).toBeGreaterThanOrEqual(400);
    const afterFailure = setup.store.webhooks.runtimeFor(armed.hookId);
    expect(afterFailure?.bundleDigest).toBe(oldDigest);
    expect(afterFailure?.executionRevision).toBe(oldRevision);
    expect(afterFailure?.armedRevision).toBe(runtime?.armedRevision);
    expect(setup.store.webhooks.trigger(PROJECT_ID, "hooked", setup.bindingId)?.armed).toBe(true);
    expect(
      setup.store.webhooks.trigger(PROJECT_ID, "hooked", setup.bindingId)?.refreshError,
    ).toBeTruthy();

    // Restoring the root and refreshing adopts the script + child edits.
    writeSourceFile(
      setup.sourceDir,
      "workflows/hooked.json",
      JSON.stringify(hookWorkflow("hooked", "child")),
    );
    const refreshed = await api(
      setup.app,
      "POST",
      `/api/projects/${PROJECT_ID}/workflows/hooked/webhook/refresh?sourceBindingId=${encodeURIComponent(setup.bindingId)}`,
    );
    expect(refreshed.status).toBe(200);
    expect((refreshed.json as { state: string }).state).toBe("current");
    const newRuntime = setup.store.webhooks.runtimeFor(armed.hookId);
    const newDigest = newRuntime?.bundleDigest ?? "";
    const newRevision = newRuntime?.executionRevision ?? "";
    expect(newDigest).not.toBe(oldDigest);
    expect(newRevision).not.toBe(oldRevision);
    expect((newRuntime?.bundle as Record<string, { name?: string }> | undefined)?.child?.name).toBe(
      "Child New",
    );
    expect(
      readFileSync(
        join(setup.dataDir, "workflow-bundles", newDigest, "scripts", "review.sh"),
        "utf8",
      ),
    ).toContain("frozen-v2");

    const deliveredNew = await deliver(setup, armed.hookId, armed.secret, "gh-new-2");
    expect(deliveredNew.status).toBe(202);
    const newRunId = (deliveredNew.json as { runId: string }).runId;
    const secondLaunch = setup.webhookLaunches.at(-1);
    expect(secondLaunch?.sourceProvenance).toMatchObject({
      bundleDigest: newDigest,
      executionRevision: newRevision,
    });
    expect(
      (secondLaunch?.workflowDependencies as Record<string, { name?: string }> | undefined)?.child
        ?.name,
    ).toBe("Child New");

    // Both revisions are retained until detach: old by its accepted run, new
    // by the armed trigger retention (and its run).
    const beforeDetachGc = await setup.bundles.collectGarbage({ dryRun: true });
    expect(beforeDetachGc.removed).not.toContain(oldDigest);
    expect(beforeDetachGc.removed).not.toContain(newDigest);

    // Detach disarms only this binding's trigger, blocks new arms/deliveries,
    // and retains accepted runs' frozen references.
    const detached = await api(
      setup.app,
      "DELETE",
      `/api/projects/${PROJECT_ID}/workflow-sources/${setup.bindingId}`,
    );
    expect(detached.status).toBe(204);
    expect(setup.store.webhooks.trigger(PROJECT_ID, "hooked", setup.bindingId)?.armed).toBe(false);
    expect(setup.store.webhooks.trigger(PROJECT_ID, "hooked")?.armed).toBe(true);
    const afterDetachDelivery = await deliver(setup, armed.hookId, armed.secret, "gh-after-detach");
    expect(afterDetachDelivery.status).toBe(409);
    expect(errorReason(afterDetachDelivery)).toBe("disarmed");
    const rearm = await api(
      setup.app,
      "POST",
      `/api/projects/${PROJECT_ID}/workflows/hooked/webhook/arm?sourceBindingId=${encodeURIComponent(setup.bindingId)}`,
    );
    expect(rearm.status).toBe(404);
    expect(setup.store.runs.get(oldRunId as never)?.sourceBundleDigest).toBe(oldDigest);
    expect(setup.store.runs.get(newRunId as never)?.sourceBundleDigest).toBe(newDigest);
    const afterDetachGc = await setup.bundles.collectGarbage();
    expect(afterDetachGc.removed).not.toContain(oldDigest);
    expect(afterDetachGc.removed).not.toContain(newDigest);
    expect(
      readFileSync(
        join(setup.dataDir, "workflow-bundles", oldDigest, "scripts", "review.sh"),
        "utf8",
      ),
    ).toContain("frozen-v1");
  });
});

describe("external workflow source polling triggers", () => {
  it("probes and delivers armed probes from the armed bundle, refreshes script edits explicitly, and disarms on detach", async () => {
    const setup = current;
    const base = `/api/projects/${PROJECT_ID}/workflows/polled/polling`;
    const query = `?sourceBindingId=${encodeURIComponent(setup.bindingId)}`;
    const armed = await api(setup.app, "POST", `${base}/arm${query}`, { intervalSeconds: 60 });
    expect(armed.status).toBe(200);
    expect((armed.json as { sourceBindingId: string }).sourceBindingId).toBe(setup.bindingId);
    const pollerRow = setup.store.pollTriggers.trigger(PROJECT_ID, "polled", setup.bindingId);
    const pollerId = pollerRow?.pollerId ?? "";
    const oldRuntime = setup.store.pollTriggers.runtimeFor(pollerId);
    const oldDigest = oldRuntime?.bundleDigest ?? "";
    const oldRevision = oldRuntime?.executionRevision ?? "";
    expect(oldDigest).toMatch(/^[0-9a-f]{64}$/u);
    expect(oldRevision).toMatch(/^[0-9a-f]{64}$/u);

    // Script-only edit makes the armed poller stale.
    writeSourceFile(setup.sourceDir, "scripts/review.sh", "#!/bin/sh\necho frozen-v2\n");
    const stale = await api(setup.app, "GET", `${base}${query}`);
    expect(stale.status).toBe(200);
    expect((stale.json as { state: string }).state).toBe("stale");

    // The next due tick probes and queues with the old armed bundle/provenance.
    setup.probeScript.push({ kind: "shell", stdout: '{"pr": 4}', exitCode: 0 });
    await setup.scheduler.tick(setup.clock.now() + 60_000);
    expect(setup.probes).toHaveLength(1);
    expect(setup.probes[0]?.sourceBindingId).toBe(setup.bindingId);
    expect(setup.probes[0]?.sourceProvenance).toMatchObject({
      sourceBindingId: setup.bindingId,
      workflowId: "polled",
      workflowSourceId: setup.sourceId,
      sourceAlias: "team",
      bundleDigest: oldDigest,
      executionRevision: oldRevision,
      workflowRelativePath: "workflows/polled.json",
    });
    expect(setup.pollLaunches).toHaveLength(1);
    expect(setup.pollLaunches[0]?.sourceProvenance).toMatchObject({
      sourceBindingId: setup.bindingId,
      bundleDigest: oldDigest,
      executionRevision: oldRevision,
    });
    const queuedRunId = setup.store.pollTriggers.trigger(
      PROJECT_ID,
      "polled",
      setup.bindingId,
    )?.lastRunId;
    expect(queuedRunId).toBeTruthy();
    expect(setup.store.runs.get(queuedRunId as never)?.sourceBundleDigest).toBe(oldDigest);
    expect(setup.store.pollTriggers.trigger(PROJECT_ID, "polled", setup.bindingId)).toMatchObject({
      armed: true,
      lastOutcome: "triggered",
    });

    // Failed refresh preserves the armed revision and records the error.
    writeSourceFile(setup.sourceDir, "workflows/polled.json", "{broken");
    const failed = await api(setup.app, "POST", `${base}/refresh${query}`);
    expect(failed.status).toBeGreaterThanOrEqual(400);
    const afterFailure = setup.store.pollTriggers.runtimeFor(pollerId);
    expect(afterFailure?.bundleDigest).toBe(oldDigest);
    expect(afterFailure?.executionRevision).toBe(oldRevision);
    expect(setup.store.pollTriggers.trigger(PROJECT_ID, "polled", setup.bindingId)).toMatchObject({
      armed: true,
    });
    expect(
      setup.store.pollTriggers.trigger(PROJECT_ID, "polled", setup.bindingId)?.refreshError,
    ).toBeTruthy();

    // Restoring and refreshing picks up the script-only change.
    writeSourceFile(
      setup.sourceDir,
      "workflows/polled.json",
      JSON.stringify(pollWorkflow("polled")),
    );
    const refreshed = await api(setup.app, "POST", `${base}/refresh${query}`);
    expect(refreshed.status).toBe(200);
    expect((refreshed.json as { state: string }).state).toBe("current");
    const newRuntime = setup.store.pollTriggers.runtimeFor(pollerId);
    expect(newRuntime?.bundleDigest).not.toBe(oldDigest);
    expect(newRuntime?.executionRevision).not.toBe(oldRevision);

    // probe-now publishes a staged bundle and probes through the source binding.
    setup.probeScript.push({ kind: "shell", stdout: "", exitCode: 0 });
    const probeNow = await api(setup.app, "POST", `${base}/probe-now${query}`);
    expect(probeNow.status).toBe(200);
    const nowProbe = setup.probes.at(-1);
    expect(nowProbe?.sourceBindingId).toBe(setup.bindingId);
    expect(nowProbe?.sourceProvenance?.bundleDigest).toBe(newRuntime?.bundleDigest);
    expect(nowProbe?.sourceProvenance?.executionRevision).toBe(newRuntime?.executionRevision);

    // Detach disarms the poller, blocks new status/arm/probe calls through the
    // binding, and keeps the accepted run's old bundle retained.
    const detached = await api(
      setup.app,
      "DELETE",
      `/api/projects/${PROJECT_ID}/workflow-sources/${setup.bindingId}`,
    );
    expect(detached.status).toBe(204);
    expect(setup.store.pollTriggers.trigger(PROJECT_ID, "polled", setup.bindingId)?.armed).toBe(
      false,
    );
    const probesBefore = setup.probes.length;
    await setup.scheduler.tick(setup.clock.now() + 120_000);
    expect(setup.probes.length).toBe(probesBefore);
    const statusAfterDetach = await api(setup.app, "GET", `${base}${query}`);
    expect(statusAfterDetach.status).toBe(404);
    const armAfterDetach = await api(setup.app, "POST", `${base}/arm${query}`, {
      intervalSeconds: 60,
    });
    expect(armAfterDetach.status).toBe(404);
    const probeAfterDetach = await api(setup.app, "POST", `${base}/probe-now${query}`);
    expect(probeAfterDetach.status).toBe(404);
    expect(setup.store.runs.get(queuedRunId as never)?.sourceBundleDigest).toBe(oldDigest);
    const gc = await setup.bundles.collectGarbage();
    expect(gc.removed).not.toContain(oldDigest);
    expect(existsSync(join(setup.dataDir, "workflow-bundles", oldDigest))).toBe(true);
  });
});
