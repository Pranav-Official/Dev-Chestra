import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkflowFile } from "@devchestra/schema";
import { openStore, type Store } from "@devchestra/store";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  canonicalSourceRoot,
  readSourceManifest,
  type WorkflowSourceDetachContext,
  WorkflowSourceService,
} from "../src/workflow-sources/registry.js";
import { ManagedWorkflowService, type WorkflowProject } from "../src/workflows/service.js";

let root: string;
let dataDir: string;
let projectDirA: string;
let projectDirB: string;
let sourceDir: string;
let store: Store;
let sources: WorkflowSourceService;
let service: ManagedWorkflowService;
let projectA: WorkflowProject;
let projectB: WorkflowProject;

function writeManifest(dir: string, value: unknown): void {
  writeFileSync(join(dir, "devchestra-source.json"), JSON.stringify(value), "utf8");
}

function writeWorkflow(dir: string, relativeDir: string, workflow: WorkflowFile): void {
  mkdirSync(join(dir, relativeDir), { recursive: true });
  writeFileSync(join(dir, relativeDir, `${workflow.id}.json`), JSON.stringify(workflow, null, 2));
}

function simpleWorkflow(id: string, name = id): WorkflowFile {
  return {
    schemaVersion: 1,
    id,
    name,
    graph: {
      nodes: [
        { id: "start", type: "start", name: "Start", params: [] },
        { id: "end", type: "end", name: "End", status: "success", result: "{}" },
      ],
      edges: [{ id: "e1", from: "start", to: "end" }],
    },
  };
}

function promptWorkflow(id: string, promptFile: string): WorkflowFile {
  return {
    schemaVersion: 1,
    id,
    name: "Prompt",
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

type Failure = { code: string; details?: unknown };

function isFailure(value: unknown): value is Failure {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { code?: unknown }).code === "string"
  );
}

function failureSync(fn: () => unknown): Failure {
  try {
    fn();
  } catch (error) {
    if (isFailure(error)) return error;
    throw error;
  }
  throw new Error("expected a coded failure");
}

async function failure(promise: Promise<unknown>): Promise<Failure> {
  try {
    await promise;
  } catch (error) {
    if (isFailure(error)) return error;
    throw error;
  }
  throw new Error("expected a coded failure");
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "devchestra-source-service-"));
  dataDir = join(root, "data");
  projectDirA = join(root, "product-a");
  projectDirB = join(root, "product-b");
  sourceDir = join(root, "team-source");
  for (const dir of [dataDir, projectDirA, projectDirB, sourceDir])
    mkdirSync(dir, { recursive: true });
  mkdirSync(join(sourceDir, "workflows"), { recursive: true });
  writeManifest(sourceDir, {
    version: 1,
    workflowsDir: "workflows",
    bundlePaths: ["workflows", "scripts", "prompts"],
  });
  mkdirSync(join(sourceDir, "scripts"), { recursive: true });
  mkdirSync(join(sourceDir, "prompts"), { recursive: true });
  writeWorkflow(sourceDir, "workflows", simpleWorkflow("review", "Review"));
  writeWorkflow(sourceDir, "workflows", simpleWorkflow("review-other", "Review Other"));
  writeFileSync(join(sourceDir, "scripts", "review.sh"), "#!/bin/sh\necho review\n");
  writeFileSync(join(sourceDir, "prompts", "reviewer.md"), "Review carefully.");
  store = openStore({ file: join(dataDir, "devchestra.db") });
  store.projects.ensure({ id: "pA", name: "A", path: projectDirA, kind: "folder" });
  store.projects.ensure({ id: "pB", name: "B", path: projectDirB, kind: "git" });
  projectA = { id: "pA", path: projectDirA, kind: "folder", missing: false };
  projectB = { id: "pB", path: projectDirB, kind: "git", missing: false };
  sources = new WorkflowSourceService({ registry: store.workflowSources, dataDir });
  service = new ManagedWorkflowService({ dataDir, sources });
});

afterEach(() => {
  try {
    store.close();
  } catch {
    // already closed
  }
  rmSync(root, { recursive: true, force: true });
});

describe("workflow source registration and manifest validation", () => {
  it("canonicalizes local roots and rejects escapes into the data directory", () => {
    const canonical = canonicalSourceRoot(sourceDir, dataDir);
    expect(canonical).toBe(sourceDir);
    const link = join(root, "source-link");
    symlinkSync(sourceDir, link);
    expect(canonicalSourceRoot(link, dataDir)).toBe(sourceDir);

    expect(failureSync(() => canonicalSourceRoot("relative/path", dataDir)).code).toBe(
      "E_VALIDATION",
    );
    expect(failureSync(() => canonicalSourceRoot(join(root, "missing"), dataDir)).code).toBe(
      "E_NOT_FOUND",
    );
    const file = join(root, "a-file");
    writeFileSync(file, "x");
    expect(failureSync(() => canonicalSourceRoot(file, dataDir)).code).toBe("E_VALIDATION");
    expect(failureSync(() => canonicalSourceRoot(dataDir, dataDir)).code).toBe("E_FORBIDDEN");
    const insideData = join(dataDir, "inside");
    mkdirSync(insideData);
    expect(failureSync(() => canonicalSourceRoot(insideData, dataDir)).code).toBe("E_FORBIDDEN");
    // A source containing the data directory is also an overlap.
    const parent = mkdtempSync(join(tmpdir(), "devchestra-source-parent-"));
    const nestedData = join(parent, "data");
    mkdirSync(nestedData);
    try {
      expect(failureSync(() => canonicalSourceRoot(parent, nestedData)).code).toBe("E_FORBIDDEN");
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it("validates devchestra-source.json strictly and safely", () => {
    const valid = readSourceManifest(sourceDir);
    expect(valid).toEqual({
      version: 1,
      workflowsDir: "workflows",
      bundlePaths: ["workflows", "scripts", "prompts"],
    });

    const legacy = mkdtempSync(join(tmpdir(), "devchestra-legacy-source-"));
    try {
      expect(readSourceManifest(legacy)).toBeNull();
      writeFileSync(
        join(legacy, "devchestra-source.json"),
        JSON.stringify({ version: 1, workflowsDir: "workflows", bundlePaths: ["."] }),
      );
      expect(readSourceManifest(legacy)).toEqual({
        version: 1,
        workflowsDir: "workflows",
        bundlePaths: ["."],
      });
      writeFileSync(join(legacy, "devchestra-source.json"), "{bad");
      expect(failureSync(() => readSourceManifest(legacy)).code).toBe("E_VALIDATION");
      for (const invalid of [
        {},
        { version: 2, workflowsDir: "workflows", bundlePaths: ["workflows"] },
        { version: 1, workflowsDir: "workflows", bundlePaths: ["workflows"], extra: true },
        { version: 1, workflowsDir: ".", bundlePaths: ["."] },
        { version: 1, workflowsDir: "/workflows", bundlePaths: ["/workflows"] },
        { version: 1, workflowsDir: "../workflows", bundlePaths: ["workflows"] },
        { version: 1, workflowsDir: "workflows", bundlePaths: [] },
        { version: 1, workflowsDir: "workflows", bundlePaths: ["scripts"] },
        { version: 1, workflowsDir: "workflows", bundlePaths: ["workflows", "workflows"] },
        { version: 1, workflowsDir: "workflows", bundlePaths: ["workflows", "Workflows"] },
        { version: 1, workflowsDir: "workflows", bundlePaths: ["workflows", ".git"] },
        { version: 1, workflowsDir: ".git", bundlePaths: [".git"] },
        { version: 1, workflowsDir: "work\\flows", bundlePaths: ["workflows"] },
      ]) {
        writeFileSync(join(legacy, "devchestra-source.json"), JSON.stringify(invalid));
        expect(failureSync(() => readSourceManifest(legacy)).code, JSON.stringify(invalid)).toBe(
          "E_VALIDATION",
        );
      }
    } finally {
      rmSync(legacy, { recursive: true, force: true });
    }
  });

  it("rejects symlinked, hard-linked, oversized and non-directory manifest paths", () => {
    const dir = mkdtempSync(join(tmpdir(), "devchestra-manifest-"));
    const outside = mkdtempSync(join(tmpdir(), "devchestra-manifest-out-"));
    try {
      const target = join(outside, "manifest.json");
      writeFileSync(
        target,
        JSON.stringify({ version: 1, workflowsDir: "workflows", bundlePaths: ["workflows"] }),
      );
      symlinkSync(target, join(dir, "devchestra-source.json"));
      expect(failureSync(() => readSourceManifest(dir)).code).toBe("E_FORBIDDEN_PATH");
      rmSync(join(dir, "devchestra-source.json"));

      writeFileSync(
        join(outside, "other.md"),
        JSON.stringify({ version: 1, workflowsDir: "workflows", bundlePaths: ["workflows"] }),
      );
      // Hard link (same inode, nlink 2).
      linkSync(join(outside, "other.md"), join(dir, "devchestra-source.json"));
      expect(failureSync(() => readSourceManifest(dir)).code).toBe("E_FORBIDDEN_PATH");

      // Oversized manifest fails before JSON parsing.
      rmSync(join(dir, "devchestra-source.json"));
      writeFileSync(
        join(dir, "devchestra-source.json"),
        `{"version":1,"workflowsDir":"workflows","bundlePaths":["workflows"],"pad":"${"x".repeat(300 * 1024)}"}`,
      );
      expect(failureSync(() => readSourceManifest(dir)).code).toBe("E_PAYLOAD_TOO_LARGE");

      writeFileSync(
        join(dir, "devchestra-source.json"),
        JSON.stringify({ version: 1, workflowsDir: "workflows", bundlePaths: ["workflows"] }),
      );
      // workflowsDir exists as a regular file, not a directory.
      writeFileSync(join(dir, "workflows"), "not a directory");
      expect(failureSync(() => readSourceManifest(dir)).code).toBe("E_VALIDATION");
      rmSync(join(dir, "workflows"));
      // Symlinked path segment.
      mkdirSync(join(outside, "real-workflows"));
      symlinkSync(join(outside, "real-workflows"), join(dir, "workflows"));
      expect(failureSync(() => readSourceManifest(dir)).code).toBe("E_FORBIDDEN_PATH");
      rmSync(join(dir, "workflows"));
      // Non-directory intermediate segment.
      writeFileSync(join(dir, "blocked"), "file");
      writeFileSync(
        join(dir, "devchestra-source.json"),
        JSON.stringify({ version: 1, workflowsDir: "blocked/workflows", bundlePaths: ["blocked"] }),
      );
      expect(failureSync(() => readSourceManifest(dir)).code).toBe("E_VALIDATION");
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("registers sources with health, validates before persist, and serves source views", () => {
    const legacy = join(root, "legacy-source");
    mkdirSync(legacy);
    const registered = sources.registerLocalSource({ path: legacy, name: "Legacy" });
    expect(registered.source.id.startsWith("wfs_")).toBe(true);
    expect(registered.health).toBe("missing-workflows-dir");
    expect(registered.workflowsDir).toBe(".devchestra/workflows");
    expect(registered.manifest).toBeNull();
    expect(registered.missing).toBe(false);
    mkdirSync(join(legacy, ".devchestra", "workflows"), { recursive: true });
    expect(sources.getSource(registered.source.id).health).toBe("ok");

    const broken = join(root, "broken-source");
    mkdirSync(broken);
    writeFileSync(join(broken, "devchestra-source.json"), "{broken");
    expect(failureSync(() => sources.registerLocalSource({ path: broken })).code).toBe(
      "E_VALIDATION",
    );
    expect(sources.listSources().map((view) => view.source.id)).toEqual([registered.source.id]);

    const valid = sources.registerLocalSource({ path: sourceDir, name: "Team" });
    expect(valid.health).toBe("ok");
    expect(valid.manifest?.workflowsDir).toBe("workflows");
    expect(
      sources
        .listSources()
        .map((view) => view.source.name)
        .sort(),
    ).toEqual(["Legacy", "Team"]);

    renameSync(sourceDir, join(root, "renamed-source"));
    expect(sources.getSource(valid.source.id).health).toBe("missing");
    expect(sources.getSource(valid.source.id).missing).toBe(true);
    const moved = join(root, "renamed-source");
    const relinked = sources.relinkSource(valid.source.id, moved);
    expect(relinked.source.id).toBe(valid.source.id);
    expect(relinked.source.canonicalRoot).toBe(moved);
    expect(relinked.health).toBe("ok");
    expect(failureSync(() => sources.getSource("wfs_missing")).code).toBe("E_NOT_FOUND");
    sources.removeSource(valid.source.id);
    expect(sources.listSources().some((view) => view.source.id === valid.source.id)).toBe(false);
  });
});

describe("workflow source bindings, resolution and sharing", () => {
  it("attaches one source across projects, resolves explicitly, and keeps built-in fallback", () => {
    const source = sources.registerLocalSource({ path: sourceDir, name: "Team" }).source;
    const bindA = sources.attachToProject(projectA, { sourceId: source.id, alias: "team" });
    const bindB = sources.attachToProject(projectB, { sourceId: source.id, alias: "automation" });
    expect(bindA.id).not.toBe(bindB.id);
    expect(sources.listBindings(projectA.id).map((row) => row.kind)).toEqual([
      "builtin",
      "local-checkout",
    ]);

    const resolvedA = sources.resolve(projectA, bindA.id);
    expect(resolvedA).toMatchObject({
      projectId: "pA",
      bindingId: bindA.id,
      sourceId: source.id,
      kind: "local-checkout",
      alias: "team",
      enabled: true,
      editMode: "editable",
      editable: true,
      missing: false,
      workflowsRelativeDir: "workflows",
      workflowsDir: join(sourceDir, "workflows"),
      root: sourceDir,
      manifest: {
        version: 1,
        workflowsDir: "workflows",
        bundlePaths: ["workflows", "scripts", "prompts"],
      },
      bundlePaths: ["workflows", "scripts", "prompts"],
    });
    expect(sources.resolve(projectB, bindB.id).alias).toBe("automation");
    expect(sources.resolveByAlias(projectA, "team").bindingId).toBe(bindA.id);
    expect(failureSync(() => sources.resolveByAlias(projectA, "missing")).code).toBe("E_NOT_FOUND");

    // Bare / null / sentinel selectors never search attached sources.
    for (const selector of [undefined, null, "builtin"]) {
      const builtin = sources.resolve(projectA, selector);
      expect(builtin.kind).toBe("builtin");
      expect(builtin.sourceId).toBeNull();
      expect(builtin.alias).toBeNull();
      expect(builtin.root).toBe(projectDirA);
      expect(builtin.workflowsDir).toBe(join(projectDirA, ".devchestra", "workflows"));
      expect(builtin.bindingId).not.toBeNull();
    }

    // Unknown source ids are not found.
    expect(failureSync(() => sources.getSource("wfs_missing")).code).toBe("E_NOT_FOUND");
  });

  it("resolves missing, read-only and disabled bindings without leaking across projects", async () => {
    const source = sources.registerLocalSource({ path: sourceDir, name: "Team" }).source;
    const bindA = sources.attachToProject(projectA, { sourceId: source.id, alias: "team" });
    expect(failureSync(() => sources.resolve(projectB, bindA.id)).code).toBe("E_NOT_FOUND");
    expect(failureSync(() => sources.getBinding(projectB.id, bindA.id)).code).toBe("E_NOT_FOUND");

    const readOnly = sources.updateBinding(projectA.id, bindA.id, { editMode: "read-only" });
    expect(readOnly.editMode).toBe("read-only");
    expect(sources.resolve(projectA, bindA.id).editable).toBe(false);
    expect(service.get(projectA, "review", { sourceBindingId: bindA.id }).editMode).toBe(
      "read-only",
    );
    expect(
      (
        await failure(
          service.save(projectA, "review", simpleWorkflow("review"), "0".repeat(64), {
            sourceBindingId: bindA.id,
          }),
        )
      ).code,
    ).toBe("E_FORBIDDEN");
    expect(
      (await failure(service.create(projectA, { name: "New" }, { sourceBindingId: bindA.id })))
        .code,
    ).toBe("E_FORBIDDEN");
    expect(
      (
        await failure(
          service.remove(projectA, "review", "0".repeat(64), { sourceBindingId: bindA.id }),
        )
      ).code,
    ).toBe("E_FORBIDDEN");
    // Reads and runs stay allowed for a read-only source.
    expect(service.listPage(projectA, { limit: 50, sourceBindingId: bindA.id }).items).toHaveLength(
      2,
    );
    expect(
      (
        await service.run(
          projectA,
          "review",
          { params: {}, etag: service.get(projectA, "review", { sourceBindingId: bindA.id }).etag },
          { sourceBindingId: bindA.id },
        )
      ).workflowId,
    ).toBe("review");

    sources.updateBinding(projectA.id, bindA.id, { enabled: false, editMode: "editable" });
    const disabled = sources.resolve(projectA, bindA.id);
    expect(disabled.enabled).toBe(false);
    expect(service.get(projectA, "review", { sourceBindingId: bindA.id }).workflow.id).toBe(
      "review",
    );
    expect(service.listPage(projectA, { limit: 50, sourceBindingId: bindA.id }).items).toHaveLength(
      2,
    );
    const disabledActions: Array<() => unknown> = [
      () => service.create(projectA, { name: "New" }, { sourceBindingId: bindA.id }),
      () =>
        service.save(projectA, "review", simpleWorkflow("review"), "0".repeat(64), {
          sourceBindingId: bindA.id,
        }),
      () => service.remove(projectA, "review", "0".repeat(64), { sourceBindingId: bindA.id }),
      () =>
        service.run(
          projectA,
          "review",
          { params: {}, etag: "0".repeat(64) },
          { sourceBindingId: bindA.id },
        ),
      () => service.readChildNormalized(projectA, "review", { sourceBindingId: bindA.id }),
    ];
    for (const action of disabledActions) {
      expect((await failure(Promise.resolve().then(() => action()))).code).toBe("E_CONFLICT");
    }

    sources.updateBinding(projectA.id, bindA.id, { enabled: true });
    const moved = join(root, "moved-away");
    renameSync(sourceDir, moved);
    expect(sources.resolve(projectA, bindA.id).missing).toBe(true);
    expect(
      failureSync(() => service.get(projectA, "review", { sourceBindingId: bindA.id })).code,
    ).toBe("E_CONFLICT");
    const missingActions: Array<() => unknown> = [
      () => service.listPage(projectA, { limit: 50, sourceBindingId: bindA.id }),
      () => service.get(projectA, "review", { sourceBindingId: bindA.id }),
      () => service.create(projectA, { name: "New" }, { sourceBindingId: bindA.id }),
      () =>
        service.run(
          projectA,
          "review",
          { params: {}, etag: "0".repeat(64) },
          { sourceBindingId: bindA.id },
        ),
    ];
    for (const action of missingActions) {
      expect((await failure(Promise.resolve().then(() => action()))).code).toBe("E_CONFLICT");
    }
    sources.relinkSource(source.id, moved);
    expect(service.get(projectA, "review", { sourceBindingId: bindA.id }).workflow.id).toBe(
      "review",
    );

    // The same source can still be attached read-only to another product.
    sources.attachToProject(projectB, {
      sourceId: source.id,
      alias: "team",
      editMode: "read-only",
    });
    expect(
      service.get(projectB, "review", {
        sourceBindingId: store.workflowSources.getBindingByAlias("pB", "team")?.id ?? "",
      }).workflow.id,
    ).toBe("review");
  });

  it("keeps stable binding ids across alias updates/relinks and rejects source removal while attached", async () => {
    const source = sources.registerLocalSource({ path: sourceDir, name: "Team" }).source;
    const binding = sources.attachToProject(projectA, { sourceId: source.id, alias: "team" });
    const updated = sources.updateBinding(projectA.id, binding.id, { alias: "automation" });
    expect(updated.id).toBe(binding.id);
    expect(updated.alias).toBe("automation");
    expect(updated.layoutRevision).toBeGreaterThan(binding.layoutRevision);
    expect(failureSync(() => sources.removeSource(source.id)).code).toBe("E_CONFLICT");
    renameSync(sourceDir, join(root, "team-source-moved"));
    sources.relinkSource(source.id, join(root, "team-source-moved"));
    expect(store.workflowSources.getBinding(binding.id)?.id).toBe(binding.id);
    expect(store.workflowSources.getBinding(binding.id)?.alias).toBe("automation");

    const seen: WorkflowSourceDetachContext[] = [];
    const hooked = new WorkflowSourceService({
      registry: store.workflowSources,
      dataDir,
      onDetachBinding: (context) => {
        seen.push(context);
      },
    });
    const detached = await hooked.detachFromProject(projectA, binding.id);
    expect(detached.detachedAt).not.toBeNull();
    expect(seen).toHaveLength(1);
    expect(seen[0]?.binding.id).toBe(binding.id);
    expect(seen[0]?.resolved.kind).toBe("local-checkout");
    expect(seen[0]?.workflowIds).toEqual(["review", "review-other"]);
    expect(failureSync(() => sources.getBinding(projectA.id, binding.id)).code).toBe("E_NOT_FOUND");
    expect(store.workflowSources.getBinding(binding.id)?.detachedAt).not.toBeNull();

    // A throwing disarm hook aborts detach before commit.
    const reattached = sources.attachToProject(projectA, {
      sourceId: source.id,
      alias: "automation",
    });
    const aborting = new WorkflowSourceService({
      registry: store.workflowSources,
      dataDir,
      onDetachBinding: () => {
        throw new Error("trigger disarm failed");
      },
    });
    await expect(aborting.detachFromProject(projectA, reattached.id)).rejects.toThrow(
      "trigger disarm failed",
    );
    expect(store.workflowSources.getBinding(reattached.id)?.detachedAt).toBeNull();

    await sources.detachFromProject(projectA, reattached.id);
    sources.removeSource(source.id);
    expect(failureSync(() => sources.resolve(projectA, reattached.id)).code).toBe("E_NOT_FOUND");
    expect(failureSync(() => sources.getSource(source.id)).code).toBe("E_NOT_FOUND");
    expect(failureSync(() => sources.removeSource(source.id)).code).toBe("E_NOT_FOUND");
  });
});

describe("source-aware managed workflow authoring", () => {
  it("writes external workflows into the source checkout and separates identical bare ids", async () => {
    const source = sources.registerLocalSource({ path: sourceDir }).source;
    const binding = sources.attachToProject(projectA, { sourceId: source.id, alias: "team" });

    const builtin = await service.create(projectA, {
      name: "Review",
      id: "review",
      template: "linear-fake",
    });
    expect(builtin.sourceKind).toBe("builtin");
    expect(builtin.sourceBindingId).toBeNull();
    expect(builtin.relativeFile).toBe(".devchestra/workflows/review.json");

    const external = await service.create(
      projectA,
      { name: "Fresh", id: "fresh", template: "linear-fake" },
      { sourceBindingId: binding.id },
    );
    expect(external).toMatchObject({
      sourceKind: "local-checkout",
      sourceBindingId: binding.id,
      workflowSourceId: source.id,
      sourceAlias: "team",
      editMode: "editable",
      relativeFile: "workflows/fresh.json",
    });
    expect(external.workflow.id).toBe("fresh");
    expect(JSON.parse(readFileSync(join(sourceDir, "workflows", "fresh.json"), "utf8")).id).toBe(
      "fresh",
    );
    expect(external.workflow.id).toBe("fresh");

    const builtinDoc = service.get(projectA, "review");
    expect(builtinDoc.sourceKind).toBe("builtin");
    expect(builtinDoc.relativeFile).toBe(".devchestra/workflows/review.json");
    const externalDoc = service.get(projectA, "review", { sourceBindingId: binding.id });
    expect(externalDoc.sourceBindingId).toBe(binding.id);
    expect(externalDoc.relativeFile).toBe("workflows/review.json");
    expect(service.listPage(projectA, { limit: 50 }).items.map((item) => item.id)).toEqual([
      "review",
    ]);
    expect(
      service
        .listPage(projectA, { limit: 50, sourceBindingId: binding.id })
        .items.map((item) => item.id),
    ).toEqual(["fresh", "review", "review-other"]);

    // Saving external source bytes uses the source lock and ETag, not the project.
    const saved = await service.save(
      projectA,
      "review",
      { ...externalDoc.workflow, name: "Renamed external" },
      externalDoc.etag,
      { sourceBindingId: binding.id },
    );
    expect(saved.workflow.name).toBe("Renamed external");
    expect(service.get(projectA, "review").workflow.name).toBe("Review");

    await service.remove(projectA, "review", saved.etag, { sourceBindingId: binding.id });
    expect(
      failureSync(() => service.get(projectA, "review", { sourceBindingId: binding.id })).code,
    ).toBe("E_NOT_FOUND");
    expect(service.get(projectA, "review").workflow.id).toBe("review");
    // The pre-existing source workflow with the same bare id remains readable.
    const fixtureDoc = service.get(projectA, "review-other", { sourceBindingId: binding.id });
    expect(fixtureDoc.workflow.id).toBe("review-other");
  });

  it("serializes saves from two projects attached to one shared checkout", async () => {
    const source = sources.registerLocalSource({ path: sourceDir }).source;
    const bindA = sources.attachToProject(projectA, { sourceId: source.id, alias: "team" });
    const bindB = sources.attachToProject(projectB, { sourceId: source.id, alias: "team" });
    const docA = service.get(projectA, "review", { sourceBindingId: bindA.id });
    const docB = service.get(projectB, "review", { sourceBindingId: bindB.id });
    expect(docA.etag).toBe(docB.etag);

    const results = await Promise.allSettled([
      service.save(projectA, "review", { ...docA.workflow, name: "From A" }, docA.etag, {
        sourceBindingId: bindA.id,
      }),
      service.save(projectB, "review", { ...docB.workflow, name: "From B" }, docB.etag, {
        sourceBindingId: bindB.id,
      }),
    ]);
    const fulfilled = results.filter((result) => result.status === "fulfilled");
    const rejected = results.filter((result) => result.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ code: "E_CONFLICT" });
    expect(JSON.parse(readFileSync(join(sourceDir, "workflows", "review.json"), "utf8")).name).toBe(
      "From A",
    );

    // Concurrent create of the same id in the shared source has one winner.
    const creates = await Promise.allSettled([
      service.create(
        projectA,
        { name: "Shared New", id: "shared-new" },
        { sourceBindingId: bindA.id },
      ),
      service.create(
        projectB,
        { name: "Shared New", id: "shared-new" },
        { sourceBindingId: bindB.id },
      ),
    ]);
    expect(creates.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(
      (creates.find((result) => result.status === "rejected") as PromiseRejectedResult).reason,
    ).toMatchObject({ code: "E_CONFLICT" });
  });

  it("inlines source-root promptFile assets for external root and child runs only", async () => {
    const source = sources.registerLocalSource({ path: sourceDir }).source;
    const binding = sources.attachToProject(projectA, { sourceId: source.id, alias: "team" });
    writeWorkflow(sourceDir, "workflows", promptWorkflow("prompted", "prompts/reviewer.md"));
    const doc = service.get(projectA, "prompted", { sourceBindingId: binding.id });
    const run = await service.run(
      projectA,
      "prompted",
      { params: {}, etag: doc.etag },
      { sourceBindingId: binding.id },
    );
    expect(JSON.stringify(run.snapshot)).toContain("Review carefully.");
    expect(run.workflowRelativePath).toBe("workflows/prompted.json");
    expect(run.sourceBindingId).toBe(binding.id);
    const child = await service.readChildNormalized(projectA, "prompted", {
      sourceBindingId: binding.id,
    });
    expect(JSON.stringify(child.normalized)).toContain("Review carefully.");
    expect(child.sourceBindingId).toBe(binding.id);
    expect(child.relativeFile).toBe("workflows/prompted.json");

    // Built-in sources keep the legacy rejection for managed promptFile runs.
    const builtinDoc = await service.create(projectA, {
      name: "Prompted",
      id: "prompted",
      template: "linear-fake",
    });
    const agent = builtinDoc.workflow.graph.nodes.find((node) => node.type === "agent");
    if (agent === undefined || agent.type !== "agent") throw new Error("missing agent");
    const mutated: WorkflowFile = {
      ...builtinDoc.workflow,
      graph: {
        ...builtinDoc.workflow.graph,
        nodes: builtinDoc.workflow.graph.nodes.map((node) => {
          if (node.type !== "agent" || node.id !== agent.id) return node;
          const { prompt: _prompt, ...rest } = node;
          return { ...rest, promptFile: "prompts/reviewer.md" };
        }),
      },
    };
    const saved = await service.save(projectA, "prompted", mutated, builtinDoc.etag);
    expect(
      (await failure(service.run(projectA, "prompted", { params: {}, etag: saved.etag }))).code,
    ).toBe("E_NOT_SUPPORTED");

    // Prompt path containment: traversal/absolute paths and symlinks are rejected.
    for (const bad of ["../secret.md", "/etc/passwd", "prompts/../../secret.md", "prompts\\x.md"]) {
      writeWorkflow(sourceDir, "workflows", promptWorkflow("bad-prompt", bad));
      const badDoc = service.get(projectA, "bad-prompt", { sourceBindingId: binding.id });
      expect(
        (
          await failure(
            service.run(
              projectA,
              "bad-prompt",
              { params: {}, etag: badDoc.etag },
              { sourceBindingId: binding.id },
            ),
          )
        ).code,
      ).toMatch(/E_VALIDATION|E_FORBIDDEN_PATH/);
    }
    const outsidePrompt = join(root, "secret.md");
    writeFileSync(outsidePrompt, "secret");
    symlinkSync(outsidePrompt, join(sourceDir, "prompts", "linked.md"));
    writeWorkflow(sourceDir, "workflows", promptWorkflow("linked-prompt", "prompts/linked.md"));
    const linkedDoc = service.get(projectA, "linked-prompt", { sourceBindingId: binding.id });
    expect(
      (
        await failure(
          service.run(
            projectA,
            "linked-prompt",
            { params: {}, etag: linkedDoc.etag },
            { sourceBindingId: binding.id },
          ),
        )
      ).code,
    ).toBe("E_FORBIDDEN_PATH");
  });

  it("rejects explicit external selectors when the service has no source registry", () => {
    const bareService = new ManagedWorkflowService({ dataDir });
    expect(
      failureSync(() => bareService.get(projectA, "review", { sourceBindingId: "wfsb_x" })).code,
    ).toBe("E_NOT_SUPPORTED");
    expect(bareService.listPage(projectA, { limit: 50 }).items).toEqual([]);
  });
});
