import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { openStore, type Store } from "@devchestra/store";
import { realRoot } from "@devchestra/workspaces";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CliOptions } from "../src/args.js";
import { executeRun } from "../src/commands.js";
import { executeWorkflowSourceCommands } from "../src/workflow-source-commands.js";

let root: string;
let project: string;
let dataDir: string;
let sourceRoot: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function writeFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function shellWorkflow(id: string, childId?: string): Record<string, unknown> {
  const nodes: Record<string, unknown>[] = [
    { id: "start", type: "start", name: "Start", params: [] },
  ];
  const edges: Record<string, unknown>[] = [];
  const link = (from: string, to: string): void => {
    edges.push({ id: `e${edges.length + 1}`, from, to });
  };
  let previous = "start";
  if (childId !== undefined) {
    nodes.push({ id: "call", type: "workflow", name: "Call", workflowId: childId, inputs: {} });
    link(previous, "call");
    previous = "call";
  } else {
    nodes.push({
      id: "s1",
      type: "shell",
      name: "Run",
      command: 'bash "$DEVCHESTRA_WORKFLOW_DIR/scripts/run.sh"',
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
    result: childId === undefined ? "{}" : "call",
  });
  link(previous, "end");
  return { schemaVersion: 1, id, name: id, graph: { nodes, edges } };
}

function options(workflow: string, overrides: Partial<CliOptions> = {}): CliOptions {
  return {
    command: "run",
    workflow,
    project,
    dataDir,
    params: {},
    json: false,
    nonInteractive: false,
    retryUncertainShell: false,
    noOpen: true,
    printUrl: false,
    probeDecisions: false,
    ...overrides,
  };
}

function withStore<T>(run: (store: Store) => T): T {
  const store = openStore({ file: join(dataDir, "devchestra.db") });
  try {
    return run(store);
  } finally {
    store.close();
  }
}

function latestRun(store: Store, workflowId: string) {
  const id = store.projects.findByPath(realRoot(project))?.id;
  if (id === undefined) throw new Error("project not registered");
  const items = store.runs.list({ projectId: id, workflowId }).items;
  return items[0];
}

function stdoutOf(store: Store, runId: string, path: string): string {
  const output = store.outputs.get({
    runId: runId as never,
    path: path as never,
    attempt: 1,
  });
  return String((output?.json as { stdout?: string } | undefined)?.stdout ?? "");
}

async function registerAndAttach(alias = "automation"): Promise<void> {
  await executeWorkflowSourceCommands([
    "node",
    "devchestra",
    "workflow-source",
    "register",
    sourceRoot,
    "--name",
    "team",
    "--data-dir",
    dataDir,
    "--json",
  ]);
  await executeWorkflowSourceCommands([
    "node",
    "devchestra",
    "project",
    "workflow-source",
    "attach",
    "team",
    "--project",
    project,
    "--alias",
    alias,
    "--data-dir",
    dataDir,
    "--json",
  ]);
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "devchestra-cli-source-"));
  project = join(root, "product");
  dataDir = join(root, "data");
  sourceRoot = join(root, "workflow-source");
  mkdirSync(project, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(sourceRoot, { recursive: true });
  git(project, "init", "-q");
  git(project, "config", "user.email", "devchestra@test.invalid");
  git(project, "config", "user.name", "DevChestra Test");
  writeFile(join(project, "committed.txt"), "product\n");
  git(project, "add", "committed.txt");
  git(project, "commit", "-qm", "initial");

  writeFile(
    join(sourceRoot, "devchestra-source.json"),
    JSON.stringify({
      version: 1,
      workflowsDir: "workflows",
      bundlePaths: ["workflows", "scripts"],
    }),
  );
  writeFile(join(sourceRoot, "workflows", "quick.json"), JSON.stringify(shellWorkflow("quick")));
  writeFile(
    join(sourceRoot, "workflows", "parent.json"),
    JSON.stringify(shellWorkflow("parent", "child")),
  );
  writeFile(join(sourceRoot, "workflows", "child.json"), JSON.stringify(shellWorkflow("child")));
  writeFile(join(sourceRoot, "scripts", "marker.txt"), "marker-v1\n");
  writeFile(
    join(sourceRoot, "scripts", "run.sh"),
    `#!/usr/bin/env bash
set -eu
printf 'cwd=%s\\n' "$(pwd)"
printf 'workspace=%s\\n' "$DEVCHESTRA_WORKSPACE_DIR"
printf 'workflow=%s\\n' "$DEVCHESTRA_WORKFLOW_DIR"
printf 'data=%s\\n' "$DEVCHESTRA_RUN_DATA_DIR"
cat "$DEVCHESTRA_WORKFLOW_DIR/scripts/marker.txt"
printf 'proof\\n' > "$DEVCHESTRA_WORKSPACE_DIR/run-proof.txt"
printf 'scratch\\n' > "$DEVCHESTRA_RUN_DATA_DIR/scratch.txt"
`,
  );
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("external workflow sources CLI", () => {
  it("registers, lists, updates, detaches and removes local workflow sources", async () => {
    const run = (args: string[]) =>
      executeWorkflowSourceCommands([
        "node",
        "devchestra",
        ...args,
        "--data-dir",
        dataDir,
        "--json",
      ]);
    expect(await run(["workflow-source", "register", sourceRoot, "--name", "team"])).toBe(0);
    expect(await run(["workflow-source", "list"])).toBe(0);
    expect(await run(["workflow-source", "show", "team"])).toBe(0);
    expect(
      await run([
        "project",
        "workflow-source",
        "attach",
        "team",
        "--project",
        project,
        "--alias",
        "automation",
      ]),
    ).toBe(0);
    expect(await run(["project", "workflow-source", "list", "--project", project])).toBe(0);
    expect(await run(["workflow", "list", "--project", project, "--source", "automation"])).toBe(0);
    expect(
      await run([
        "project",
        "workflow-source",
        "update",
        "automation",
        "--project",
        project,
        "--alias",
        "renamed",
        "--edit-mode",
        "read-only",
        "--disabled",
      ]),
    ).toBe(0);

    withStore((store) => {
      const id = store.projects.findByPath(realRoot(project))!.id;
      const binding = store.workflowSources.getBindingByAlias(id, "renamed");
      expect(binding).toMatchObject({
        alias: "renamed",
        editMode: "read-only",
        enabled: false,
      });
      expect(binding?.layoutRevision).toBeGreaterThan(1);
    });

    // Mutations and runs reject a disabled/read-only source through the CLI.
    await expect(executeRun(options("renamed:quick"), dataDir)).rejects.toMatchObject({
      code: "E_CONFLICT",
    });

    expect(
      await run(["project", "workflow-source", "detach", "renamed", "--project", project]),
    ).toBe(0);
    expect(await run(["workflow-source", "remove", "team"])).toBe(0);
    withStore((store) => {
      expect(store.workflowSources.list()).toEqual([]);
    });
    expect(
      await executeWorkflowSourceCommands(["node", "devchestra", "workflow-source", "--help"]),
    ).toBe(0);
  });

  it("runs qualified workflows from the frozen bundle in a new product worktree and records provenance", async () => {
    await registerAndAttach();
    await expect(
      executeRun(options("automation:quick", { workspaceMode: "new-worktree" }), dataDir),
    ).resolves.toBe(0);

    const run = withStore((store) => {
      const summary = latestRun(store, "quick");
      if (summary === undefined) throw new Error("run missing");
      const record = store.runs.get(summary.id)!;
      return {
        record,
        stdout: stdoutOf(store, summary.id, "s1"),
        sourceId: store.workflowSources.list()[0]!.id,
      };
    });
    expect(run.record.sourceBindingId).toMatch(/^wfsb_/u);
    expect(run.record.workflowSourceId).toBe(run.sourceId);
    expect(run.record.workflowRelativePath).toBe("workflows/quick.json");
    expect(run.record.sourceAlias).toBe("automation");
    expect(run.record.sourceBundleDigest).toMatch(/^[0-9a-f]{64}$/u);
    expect(run.record.sourceSnapshotId).toMatch(/^[0-9a-f]{64}$/u);
    expect(run.stdout).toContain("marker-v1");
    const values = Object.fromEntries(
      run.stdout
        .split("\n")
        .filter((line) => line.includes("="))
        .map((line) => {
          const index = line.indexOf("=");
          return [line.slice(0, index), line.slice(index + 1)];
        }),
    );
    expect(values.cwd).toBe(values.workspace);
    expect(values.workspace).not.toBe(realRoot(project));
    expect(values.workspace?.startsWith(dataDir)).toBe(true);
    expect(values.workflow).toBe(join(dataDir, "workflow-assets", "runs", String(run.record.id)));
    expect(values.data).toBe(join(dataDir, "runs", String(run.record.id), "data"));
    expect(existsSync(join(values.workspace as string, "run-proof.txt"))).toBe(true);
    expect(git(project, "status", "--porcelain")).toBe("");

    // Script-only edits change the execution revision/bundle digest, not the workflow hash.
    writeFile(
      join(sourceRoot, "scripts", "run.sh"),
      `#!/usr/bin/env bash
set -eu
printf 'cwd=%s\\n' "$(pwd)"
printf 'workspace=%s\\n' "$DEVCHESTRA_WORKSPACE_DIR"
printf 'workflow=%s\\n' "$DEVCHESTRA_WORKFLOW_DIR"
printf 'data=%s\\n' "$DEVCHESTRA_RUN_DATA_DIR"
printf 'marker-v2\\n'
printf 'proof\\n' > "$DEVCHESTRA_WORKSPACE_DIR/run-proof.txt"
printf 'scratch\\n' > "$DEVCHESTRA_RUN_DATA_DIR/scratch.txt"
`,
    );
    await expect(
      executeRun(options("automation:quick", { workspaceMode: "new-worktree" }), dataDir),
    ).resolves.toBe(0);
    const second = withStore((store) => {
      const summary = latestRun(store, "quick");
      return {
        record: store.runs.get(summary!.id)!,
        stdout: stdoutOf(store, summary!.id, "s1"),
      };
    });
    expect(second.record.sourceBundleDigest).not.toBe(run.record.sourceBundleDigest);
    expect(second.record.sourceSnapshotId).not.toBe(run.record.sourceSnapshotId);
    expect(second.record.workflowHash).toBe(run.record.workflowHash);
    expect(second.stdout).toContain("marker-v2");
  }, 30_000);

  it("runs same-source children through the CLI with staged definitions and inherited provenance", async () => {
    await registerAndAttach();
    await expect(
      executeRun(options("automation:parent", { workspaceMode: "new-worktree" }), dataDir),
    ).resolves.toBe(0);
    const result = withStore((store) => {
      const child = latestRun(store, "child");
      const parent = latestRun(store, "parent");
      if (child === undefined || parent === undefined) throw new Error("runs missing");
      const childRecord = store.runs.get(child.id)!;
      return {
        parent: store.runs.get(parent.id)!,
        child: childRecord,
        stdout: stdoutOf(store, child.id, "s1"),
      };
    });
    expect(result.child.sourceBundleDigest).toBe(result.parent.sourceBundleDigest);
    expect(result.child.sourceSnapshotId).toBe(result.parent.sourceSnapshotId);
    expect(result.child.sourceBindingId).toBe(result.parent.sourceBindingId);
    expect(result.child.workflowRelativePath).toBe("workflows/child.json");
    expect(result.child.sourceAlias).toBe("automation");
    expect(result.stdout).toContain("marker-v1");
  }, 30_000);

  it("keeps duplicate workflow ids separate across sources and shares one source across products", async () => {
    await registerAndAttach("automation");
    const secondSource = join(root, "second-source");
    writeFile(
      join(secondSource, "devchestra-source.json"),
      JSON.stringify({
        version: 1,
        workflowsDir: "workflows",
        bundlePaths: ["workflows", "scripts"],
      }),
    );
    writeFile(
      join(secondSource, "workflows", "quick.json"),
      JSON.stringify(shellWorkflow("quick")),
    );
    writeFile(join(secondSource, "scripts", "marker.txt"), "marker-two\n");
    writeFile(
      join(secondSource, "scripts", "run.sh"),
      `#!/usr/bin/env bash
set -eu
cat "$DEVCHESTRA_WORKFLOW_DIR/scripts/marker.txt"
printf 'proof-second\n' > "$DEVCHESTRA_WORKSPACE_DIR/run-proof.txt"
`,
    );
    await executeWorkflowSourceCommands([
      "node",
      "devchestra",
      "workflow-source",
      "register",
      secondSource,
      "--name",
      "second",
      "--data-dir",
      dataDir,
      "--json",
    ]);
    await executeWorkflowSourceCommands([
      "node",
      "devchestra",
      "project",
      "workflow-source",
      "attach",
      "second",
      "--project",
      project,
      "--alias",
      "other",
      "--data-dir",
      dataDir,
      "--json",
    ]);

    await expect(
      executeRun(options("automation:quick", { workspaceMode: "new-worktree" }), dataDir),
    ).resolves.toBe(0);
    await expect(
      executeRun(options("other:quick", { workspaceMode: "new-worktree" }), dataDir),
    ).resolves.toBe(0);
    const collision = withStore((store) => {
      const runs = store.runs.list({
        projectId: store.projects.findByPath(realRoot(project))!.id,
        workflowId: "quick",
      }).items;
      return runs.slice(0, 2).map((summary) => ({
        record: store.runs.get(summary.id)!,
        stdout: stdoutOf(store, summary.id, "s1"),
      }));
    });
    expect(collision).toHaveLength(2);
    const byBinding = new Map(collision.map((entry) => [entry.record.sourceBindingId, entry]));
    expect(byBinding.size).toBe(2);
    const outputs = collision.map((entry) => entry.stdout).join("\n");
    expect(outputs).toContain("marker-v1");
    expect(outputs).toContain("marker-two");
    expect(collision[0]!.record.sourceBundleDigest).not.toBe(
      collision[1]!.record.sourceBundleDigest,
    );
    expect(collision[0]!.record.workflowHash).toBe(collision[1]!.record.workflowHash);

    // The same source serves a second product with its own binding and workspace.
    const product2 = join(root, "product-two");
    mkdirSync(product2, { recursive: true });
    await executeWorkflowSourceCommands([
      "node",
      "devchestra",
      "project",
      "workflow-source",
      "attach",
      "team",
      "--project",
      product2,
      "--alias",
      "shared",
      "--data-dir",
      dataDir,
      "--json",
    ]);
    await expect(executeRun(options("shared:quick", { project: product2 }), dataDir)).resolves.toBe(
      0,
    );
    const shared = withStore((store) => {
      const id = store.projects.findByPath(realRoot(product2))!.id;
      const summary = store.runs.list({ projectId: id, workflowId: "quick" }).items[0]!;
      return { record: store.runs.get(summary.id)! };
    });
    const source1Run = collision.find((entry) => entry.record.sourceAlias === "automation")!;
    expect(source1Run).toBeDefined();
    expect(shared.record.sourceBundleDigest).toBe(source1Run.record.sourceBundleDigest);
    expect(shared.record.sourceBindingId).not.toBe(source1Run.record.sourceBindingId);
    expect(shared.record.sourceAlias).toBe("shared");
    expect(shared.record.workflowSourceId).toBe(source1Run.record.workflowSourceId);
    expect(existsSync(join(product2, "run-proof.txt"))).toBe(true);
  }, 30_000);

  it("emits machine-readable JSON summaries for every source command", async () => {
    const chunks: string[] = [];
    const spy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    }) as never);
    try {
      const run = (args: string[]) =>
        executeWorkflowSourceCommands([
          "node",
          "devchestra",
          ...args,
          "--data-dir",
          dataDir,
          "--json",
        ]);
      await run(["workflow-source", "register", sourceRoot, "--name", "team"]);
      await run(["workflow-source", "list"]);
      await run(["workflow-source", "show", "team"]);
      await run([
        "project",
        "workflow-source",
        "attach",
        "team",
        "--project",
        project,
        "--alias",
        "automation",
      ]);
      await run(["project", "workflow-source", "show", "automation", "--project", project]);
      await run(["project", "workflow-source", "list", "--project", project]);
      await run(["workflow", "list", "--project", project, "--source", "automation"]);
      await run([
        "project",
        "workflow-source",
        "update",
        "automation",
        "--project",
        project,
        "--alias",
        "auto2",
        "--default",
      ]);
      await run(["workflow-source", "relink", "team", sourceRoot]);
      await run(["project", "workflow-source", "detach", "auto2", "--project", project]);
      await run(["workflow-source", "remove", "team"]);
    } finally {
      spy.mockRestore();
    }
    const records = chunks.flatMap((chunk) =>
      chunk
        .split("\n")
        .filter((line) => line.trim().startsWith("{"))
        .map((line) => JSON.parse(line) as Record<string, unknown>),
    );
    expect(records.length).toBeGreaterThanOrEqual(11);
    expect(records.every((record) => record.type === "summary")).toBe(true);
    expect(records[0]).toMatchObject({ source: { name: "team" }, health: "ok" });
    expect(records[1]).toMatchObject({ items: [{ source: { name: "team" } }] });
    expect(records[3]).toMatchObject({ binding: { alias: "automation", enabled: true } });
    expect((records[6] as { items: unknown[] }).items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ workflowId: "parent", qualifiedId: "automation:parent" }),
        expect.objectContaining({ workflowId: "quick", qualifiedId: "automation:quick" }),
      ]),
    );
    expect(records[7]).toMatchObject({ binding: { alias: "auto2", isDefault: true } });
    expect(records[10]).toMatchObject({ removed: true });
  });

  it("keeps legacy built-in CLI runs working and exposes the run data directory", async () => {
    writeFile(
      join(project, ".devchestra", "workflows", "legacy.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "legacy",
        name: "Legacy",
        graph: {
          nodes: [
            { id: "start", type: "start", name: "Start", params: [] },
            {
              id: "s1",
              type: "shell",
              name: "Env",
              command:
                'printf "run-data=%s\\n" "$DEVCHESTRA_RUN_DATA_DIR"; printf "workflow-dir=%s\\n" "${DEVCHESTRA_WORKFLOW_DIR-unset}"',
              timeoutMin: 5,
            },
            { id: "end", type: "end", name: "End", status: "success", result: "{}" },
          ],
          edges: [
            { id: "e1", from: "start", to: "s1" },
            { id: "e2", from: "s1", to: "end" },
          ],
        },
      }),
    );
    await expect(executeRun(options(".devchestra/workflows/legacy.json"), dataDir)).resolves.toBe(
      0,
    );
    withStore((store) => {
      const run = latestRun(store, "legacy");
      if (run === undefined) throw new Error("legacy run missing");
      expect(run.sourceBindingId).toBeNull();
      const stdout = stdoutOf(store, run.id, "s1");
      expect(stdout).toContain(`run-data=${join(dataDir, "runs", String(run.id), "data")}`);
      expect(stdout).toContain("workflow-dir=unset");
    });
  }, 30_000);
});
