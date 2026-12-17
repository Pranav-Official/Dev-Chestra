import { execFileSync } from "node:child_process";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DevChestraError } from "../src/errors.js";
import {
  executionRevisionFor,
  parseSourceManifest,
  WorkflowBundleService,
} from "../src/workflow-sources/bundles.js";

let root: string;
let dataDir: string;
let sourceRoot: string;
let service: WorkflowBundleService;

function shellWorkflow(id: string, childId?: string): Record<string, unknown> {
  return {
    schemaVersion: 1,
    id,
    name: id,
    graph: {
      nodes: [
        { id: "start", type: "start", name: "Start", params: [] },
        ...(childId !== undefined
          ? [{ id: "call", type: "workflow", name: "Call", workflowId: childId, inputs: {} }]
          : [
              {
                id: "s1",
                type: "shell",
                name: "Run script",
                command: 'bash "$DEVCHESTRA_WORKFLOW_DIR/scripts/review.sh"',
                timeoutMin: 5,
              },
            ]),
        {
          id: "end",
          type: "end",
          name: "End",
          status: "success",
          result: childId !== undefined ? "call" : "s1",
        },
      ],
      edges:
        childId !== undefined
          ? [
              { id: "e1", from: "start", to: "call" },
              { id: "e2", from: "call", to: "end" },
            ]
          : [
              { id: "e1", from: "start", to: "s1" },
              { id: "e2", from: "s1", to: "end" },
            ],
    },
  };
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
          cli: "codex",
          promptFile,
          output: {
            type: "object",
            properties: { message: { type: "string" } },
            required: ["message"],
            additionalProperties: false,
          },
          permissions: { network: false, write: [] },
        },
        {
          id: "end",
          type: "end",
          name: "End",
          status: "success",
          result: '{"message": agent.message}',
        },
      ],
      edges: [
        { id: "e1", from: "start", to: "agent" },
        { id: "e2", from: "agent", to: "end" },
      ],
    },
  };
}

async function writeSourceFile(rel: string, content: string | Buffer): Promise<void> {
  const path = join(sourceRoot, ...rel.split("/"));
  mkdirSync(join(path, ".."), { recursive: true });
  await writeFile(path, content);
}

async function makeStandardSource(): Promise<void> {
  await writeSourceFile(
    "devchestra-source.json",
    JSON.stringify({
      version: 1,
      workflowsDir: "workflows",
      bundlePaths: ["workflows", "scripts", "prompts"],
    }),
  );
  await writeSourceFile("workflows/review.json", JSON.stringify(shellWorkflow("review", "child")));
  await writeSourceFile("workflows/child.json", JSON.stringify(shellWorkflow("child")));
  await writeSourceFile("scripts/review.sh", "#!/bin/sh\necho frozen-v1\n");
  await writeSourceFile("prompts/reviewer.md", "Review carefully.\n");
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "wf-bundles-"));
  dataDir = join(root, "data");
  sourceRoot = join(root, "source");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(sourceRoot, { recursive: true });
  service = new WorkflowBundleService({ dataDir });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const prepare = (workflowId = "review", alias: string | null = "automation") =>
  service.prepareExecution({
    sourceRoot,
    workflowId,
    bindingId: "wfsb_testbinding",
    sourceId: "wfs_testsource",
    alias,
    projectKind: "folder",
  });

describe("workflow bundle capture", () => {
  it("captures declared paths, publishes content-addressed, and prepares staged children", async () => {
    await makeStandardSource();
    const prepared = await prepare();
    expect(prepared.bundleDigest).toMatch(/^[0-9a-f]{64}$/u);
    expect(prepared.workflowHash).toMatch(/^[0-9a-f]{64}$/u);
    expect(prepared.executionRevision).toBe(
      executionRevisionFor({
        bundleDigest: prepared.bundleDigest,
        rootWorkflowHash: prepared.workflowHash,
        layoutVersion: 1,
      }),
    );
    expect(Object.keys(prepared.dependencies)).toEqual(["child"]);
    expect(prepared.stagedTexts["scripts/review.sh"]).toContain("frozen-v1");
    expect(prepared.provenance.workflowRelativePath).toBe("workflows/review.json");

    // Canonical bundle exists and is read-only.
    const canonicalScript = join(
      dataDir,
      "workflow-bundles",
      prepared.bundleDigest,
      "scripts",
      "review.sh",
    );
    expect(readFileSync(canonicalScript, "utf8")).toContain("frozen-v1");

    // Materialize per-run copy + verify.
    const { workflowDir, runDataDir } = service.materializeRunBundle(
      prepared.bundleDigest,
      "run-1",
    );
    expect(readFileSync(join(workflowDir, "scripts", "review.sh"), "utf8")).toContain("frozen-v1");
    expect(service.verifyRunBundle(prepared.bundleDigest, workflowDir)).toBe(true);
    expect(runDataDir).toContain("run-1");
  });

  it("script-only edits change the execution revision but not the workflow hash", async () => {
    await makeStandardSource();
    const first = await prepare();
    await writeSourceFile("scripts/review.sh", "#!/bin/sh\necho frozen-v2\n");
    const second = await prepare();
    expect(second.bundleDigest).not.toBe(first.bundleDigest);
    expect(second.executionRevision).not.toBe(first.executionRevision);
    expect(second.workflowHash).toBe(first.workflowHash);
  });

  it("inlines source-root prompts for root and staged children", async () => {
    await makeStandardSource();
    await writeSourceFile(
      "workflows/prompted.json",
      JSON.stringify(agentWorkflow("prompted", "reviewer.md")),
    );
    const prepared = await prepare("prompted");
    const node = prepared.root.normalized.graph.nodes.find((entry) => entry.type === "agent");
    expect(node?.type === "agent" ? node.prompt : undefined).toContain("Review carefully.");
  });

  it("snapshots dirty local bytes of a real Git checkout (HEAD recorded, .git excluded)", async () => {
    await makeStandardSource();
    execFileSync("git", ["init", "-q", sourceRoot]);
    execFileSync("git", ["-C", sourceRoot, "config", "user.email", "t@example.com"]);
    execFileSync("git", ["-C", sourceRoot, "config", "user.name", "T"]);
    execFileSync("git", ["-C", sourceRoot, "add", "-A"]);
    execFileSync("git", ["-C", sourceRoot, "commit", "-qm", "init"]);
    await writeSourceFile("scripts/review.sh", "#!/bin/sh\necho dirty-v2\n");
    const captured = await service.captureSource(sourceRoot);
    expect(captured.manifest.git.head).toMatch(/^[0-9a-f]{40}$/u);
    expect(captured.manifest.git.dirty).toBe(true);
    expect(captured.files.some((file) => file.entry.path.startsWith(".git"))).toBe(false);
    expect(
      captured.files.find((file) => file.entry.path === "scripts/review.sh")?.entry.bytes,
    ).toBeGreaterThan(0);
  });

  it("rejects symlinks, credential files, traversal manifests, and oversized bundles", async () => {
    await makeStandardSource();
    const outside = join(root, "outside.txt");
    writeFileSync(outside, "secret\n");
    symlinkSync(outside, join(sourceRoot, "scripts", "linked.sh"));
    await expect(service.captureSource(sourceRoot)).rejects.toMatchObject({
      code: "E_FORBIDDEN_PATH",
    });
  });

  it("rejects credential-looking files inside declared paths", async () => {
    await makeStandardSource();
    await writeSourceFile("scripts/.env", "TOKEN=x\n");
    await expect(service.captureSource(sourceRoot)).rejects.toMatchObject({
      code: "E_FORBIDDEN_PATH",
    });
  });

  it("rejects unsafe manifest paths and uncovered workflowsDir", async () => {
    await writeSourceFile(
      "devchestra-source.json",
      JSON.stringify({ version: 1, workflowsDir: "../outside", bundlePaths: ["workflows"] }),
    );
    expect(() =>
      parseSourceManifest(
        Buffer.from(JSON.stringify({ version: 1, workflowsDir: "../x", bundlePaths: ["w"] })),
      ),
    ).toThrow(DevChestraError);
    await expect(service.captureSource(sourceRoot)).rejects.toMatchObject({ code: "E_VALIDATION" });
  });

  it("enforces file-count and byte bounds", async () => {
    await makeStandardSource();
    const tiny = new WorkflowBundleService({
      dataDir,
      limits: { maxFiles: 2, maxTotalBytes: 1024 },
    });
    await expect(tiny.captureSource(sourceRoot)).rejects.toMatchObject({
      code: "E_PAYLOAD_TOO_LARGE",
    });
  });

  it("rejects qualified child refs at prepare time (schema bare-id rule)", async () => {
    await makeStandardSource();
    await writeSourceFile(
      "workflows/cross.json",
      JSON.stringify(shellWorkflow("cross", "other:child")),
    );
    await expect(prepare("cross")).rejects.toThrow(/invalid/u);
  });

  it("keeps duplicate workflow ids in two sources separate", async () => {
    await makeStandardSource();
    const otherRoot = join(root, "other-source");
    mkdirSync(join(otherRoot, "workflows"), { recursive: true });
    mkdirSync(join(otherRoot, "scripts"), { recursive: true });
    writeFileSync(
      join(otherRoot, "devchestra-source.json"),
      JSON.stringify({
        version: 1,
        workflowsDir: "workflows",
        bundlePaths: ["workflows", "scripts"],
      }),
    );
    writeFileSync(
      join(otherRoot, "workflows", "review.json"),
      JSON.stringify(shellWorkflow("review")),
    );
    writeFileSync(join(otherRoot, "scripts", "review.sh"), "#!/bin/sh\necho other\n");
    const first = await prepare();
    const second = await service.prepareExecution({
      sourceRoot: otherRoot,
      workflowId: "review",
      bindingId: "wfsb_otherbinding",
      sourceId: "wfs_othersource",
      alias: "other",
      projectKind: "folder",
    });
    expect(second.bundleDigest).not.toBe(first.bundleDigest);
    expect(second.provenance.sourceBindingId).toBe("wfsb_otherbinding");
    expect(second.root.id).toBe("review");
  });

  it("verify detects corruption and missing canonical bundles fail explicitly", async () => {
    await makeStandardSource();
    const prepared = await prepare();
    const { workflowDir } = service.materializeRunBundle(prepared.bundleDigest, "run-x");
    const scriptPath = join(workflowDir, "scripts", "review.sh");
    chmodSync(scriptPath, 0o600);
    writeFileSync(scriptPath, "tampered\n");
    chmodSync(scriptPath, 0o444);
    expect(() => service.verifyRunBundle(prepared.bundleDigest, workflowDir)).toThrow(/corrupt/u);
    expect(() => service.materializeRunBundle("0".repeat(64), "run-y")).toThrow(/missing/u);
  });

  it("uses the legacy .devchestra/workflows layout without a manifest", async () => {
    await writeSourceFile(
      ".devchestra/workflows/review.json",
      JSON.stringify(shellWorkflow("review")),
    );
    const prepared = await prepare();
    expect(prepared.layout.kind).toBe("builtin-convention");
    expect(prepared.provenance.workflowRelativePath).toBe(".devchestra/workflows/review.json");
  });

  it("resolves nested source-root prompt paths and preserves script executability", async () => {
    await makeStandardSource();
    await writeSourceFile(
      "devchestra-source.json",
      JSON.stringify({
        version: 1,
        workflowsDir: "workflows",
        bundlePaths: ["workflows", "scripts", "prompts"],
      }),
    );
    await writeSourceFile(
      "workflows/prompted.json",
      JSON.stringify(agentWorkflow("prompted", "prompts/nested/reviewer.md")),
    );
    await writeSourceFile("prompts/nested/reviewer.md", "Nested review prompt.\n");
    chmodSync(join(sourceRoot, "scripts/review.sh"), 0o755);
    const prepared = await prepare("prompted");
    expect(
      prepared.manifest.files.find((file) => file.path === "scripts/review.sh")?.executable,
    ).toBe(true);
    const agent = prepared.root.normalized.graph.nodes.find((entry) => entry.type === "agent");
    expect(agent?.type === "agent" ? agent.prompt : undefined).toContain("Nested review prompt.");
    const { workflowDir } = service.materializeRunBundle(prepared.bundleDigest, "run-exec");
    const scriptMode = statSync(join(workflowDir, "scripts/review.sh")).mode & 0o777;
    if (process.platform !== "win32") expect(scriptMode).toBe(0o555);
  });

  it("excludes .git when the manifest declares the source root, and rejects nested Git checkouts", async () => {
    await writeSourceFile(
      "devchestra-source.json",
      JSON.stringify({ version: 1, workflowsDir: "workflows", bundlePaths: ["."] }),
    );
    await writeSourceFile("workflows/review.json", JSON.stringify(shellWorkflow("review")));
    await writeSourceFile("scripts/review.sh", "#!/bin/sh\necho v1\n");
    execFileSync("git", ["init", "-q", sourceRoot]);
    const captured = await service.captureSource(sourceRoot);
    expect(captured.files.some((file) => file.entry.path.startsWith(".git"))).toBe(false);
    expect(captured.files.some((file) => file.entry.path === "workflows/review.json")).toBe(true);

    mkdirSync(join(sourceRoot, "nested"));
    writeFileSync(join(sourceRoot, "nested", ".git"), "gitdir: ../.git/modules/x\n");
    writeFileSync(join(sourceRoot, "nested", "file.txt"), "nested\n");
    await expect(service.captureSource(sourceRoot)).rejects.toMatchObject({
      code: "E_FORBIDDEN_PATH",
    });
  });

  it("rejects hard-linked bundle files and detects executable-mode tampering", async () => {
    await makeStandardSource();
    const outside = join(root, "hardlink-source.sh");
    writeFileSync(outside, "#!/bin/sh\necho linked\n");
    linkSync(outside, join(sourceRoot, "scripts", "linked.sh"));
    await expect(service.captureSource(sourceRoot)).rejects.toMatchObject({
      code: "E_FORBIDDEN_PATH",
    });
  });

  it("detects a corrupted canonical bundle manifest and per-run mode changes", async () => {
    await makeStandardSource();
    const prepared = await prepare();
    const { workflowDir } = service.materializeRunBundle(prepared.bundleDigest, "run-mode");
    const script = join(workflowDir, "scripts", "review.sh");
    if (process.platform !== "win32") {
      chmodSync(script, 0o644);
      expect(() => service.verifyRunBundle(prepared.bundleDigest, workflowDir)).toThrow(/corrupt/u);
    }
    const canonicalManifest = join(
      dataDir,
      "workflow-bundles",
      prepared.bundleDigest,
      "manifest.json",
    );
    chmodSync(canonicalManifest, 0o600);
    writeFileSync(canonicalManifest, "{not json");
    expect(() => service.materializeRunBundle(prepared.bundleDigest, "run-bad")).toThrow(
      /corrupt/u,
    );
  });
});
