import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunChangesResponse } from "@devchestra/api";
import type { RunId } from "@devchestra/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { inspectWorkspaceChanges, parseUnifiedDiff } from "../src/browser/run-changes.js";
import {
  type BrowserQueryPort,
  type BrowserRunControllerPort,
  type ProjectView,
  type RunningBrowserServer,
  type RunSummary,
  type RunWorkspaceLookup,
  startBrowserServer,
} from "../src/index.js";

const TOKEN = "d".repeat(43);
const RUN_ID = "01ARZ3NDEKTSV4RRFFQ69G5FAV" as RunId;
const MISSING_RUN_ID = "01ARZ3NDEKTSV4RRFFQ69G5FAW" as RunId;

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test Bot",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test Bot",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}

async function initRepo(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.name", "Test Bot"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  await writeFile(join(dir, ".gitignore"), "ignored.log\n", "utf8");
  await writeFile(join(dir, "keep.ts"), "export const a = 1;\nexport const b = 2;\n", "utf8");
  await writeFile(join(dir, "remove.ts"), "export const legacy = true;\n", "utf8");
  await writeFile(join(dir, "rename-me.ts"), "export const stable = 'same';\n", "utf8");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-m", "initial commit"]);
  return git(dir, ["rev-parse", "HEAD"]);
}

describe("parseUnifiedDiff", () => {
  it("parses hunks, single-line ranges, renames, binary files, and truncation limits", () => {
    const diff = [
      "diff --git a/src/my file.ts b/src/my file.ts",
      "index 1111111..2222222 100644",
      "--- a/src/my file.ts",
      "+++ b/src/my file.ts",
      "@@ -1 +1,2 @@",
      "-const x = 1;",
      "+const x = 2;",
      "+const y = 3;",
      "\\ No newline at end of file",
      "diff --git a/old.ts b/new.ts",
      "similarity index 100%",
      "rename from old.ts",
      "rename to new.ts",
      "diff --git a/icon.png b/icon.png",
      "new file mode 100644",
      "Binary files /dev/null and b/icon.png differ",
      "",
    ].join("\n");

    const full = parseUnifiedDiff(diff);
    expect(full.truncatedFiles).toBe(0);
    expect(full.files).toHaveLength(3);

    expect(full.files[0]).toMatchObject({
      path: "src/my file.ts",
      status: "modified",
      insertions: 2,
      deletions: 1,
      binary: false,
      truncated: false,
    });
    expect(full.files[0]?.hunks[0]?.lines).toEqual([
      { kind: "del", oldLine: 1, newLine: null, text: "const x = 1;" },
      { kind: "add", oldLine: null, newLine: 1, text: "const x = 2;" },
      { kind: "add", oldLine: null, newLine: 2, text: "const y = 3;" },
      { kind: "meta", oldLine: null, newLine: null, text: "\\ No newline at end of file" },
    ]);

    expect(full.files[1]).toEqual({
      path: "new.ts",
      oldPath: "old.ts",
      status: "renamed",
      insertions: 0,
      deletions: 0,
      binary: false,
      truncated: false,
      hunks: [],
    });

    expect(full.files[2]).toEqual({
      path: "icon.png",
      status: "added",
      insertions: 0,
      deletions: 0,
      binary: true,
      truncated: false,
      hunks: [],
    });

    const limitedLines = parseUnifiedDiff(diff, { maxLinesPerFile: 2 });
    expect(limitedLines.files[0]?.truncated).toBe(true);
    expect(limitedLines.files[0]?.hunks[0]?.lines).toHaveLength(2);
    expect(limitedLines.files[0]?.insertions).toBe(2);
    expect(limitedLines.files[0]?.deletions).toBe(1);

    const limitedFiles = parseUnifiedDiff(diff, { maxFiles: 2 });
    expect(limitedFiles.files).toHaveLength(2);
    expect(limitedFiles.truncatedFiles).toBe(1);
  });
});

describe("inspectWorkspaceChanges (real git repos)", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "devchestra-changes-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("reports a clean git repository accurately", async () => {
    const repo = join(root, "clean");
    const head = await initRepo(repo);

    const result = await inspectWorkspaceChanges(repo);
    expect(result).toEqual({
      available: true,
      workspacePath: repo,
      branch: "main",
      baseCommit: null,
      headCommit: head,
      stats: { filesChanged: 0, insertions: 0, deletions: 0, truncatedFiles: 0 },
      files: [],
    });
  });

  it("captures modified, staged added, deleted, renamed, untracked text, binary, and ignores gitignored files", async () => {
    const repo = join(root, "dirty");
    await initRepo(repo);

    // Modified unstaged
    await writeFile(
      join(repo, "keep.ts"),
      "export const a = 1;\nexport const b = 42;\nexport const c = 3;\n",
      "utf8",
    );
    // Deleted unstaged
    await unlink(join(repo, "remove.ts"));
    // Renamed (staged)
    git(repo, ["mv", "rename-me.ts", "renamed.ts"]);
    // Added (staged)
    await writeFile(join(repo, "staged-new.ts"), "export const staged = 1;\n", "utf8");
    git(repo, ["add", "staged-new.ts"]);
    // Untracked text
    await writeFile(join(repo, "untracked.ts"), "line one\nline two\n", "utf8");
    // Untracked binary
    await writeFile(join(repo, "blob.bin"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    // Ignored file (must NOT appear)
    await writeFile(join(repo, "ignored.log"), "secret noise\n", "utf8");

    const result = await inspectWorkspaceChanges(repo);
    expect(result.available).toBe(true);
    expect(result.branch).toBe("main");
    expect(result.files.map((f) => f.path)).not.toContain("ignored.log");

    const byPath = new Map(result.files.map((f) => [f.path, f]));

    const modified = byPath.get("keep.ts");
    expect(modified).toMatchObject({
      status: "modified",
      insertions: 2,
      deletions: 1,
      binary: false,
    });
    expect(modified?.hunks.length).toBe(1);

    const deleted = byPath.get("remove.ts");
    expect(deleted).toMatchObject({ status: "deleted", insertions: 0, deletions: 1 });

    const renamed = byPath.get("renamed.ts");
    expect(renamed).toMatchObject({ status: "renamed", oldPath: "rename-me.ts" });

    const added = byPath.get("staged-new.ts");
    expect(added).toMatchObject({ status: "added", insertions: 1, deletions: 0 });

    const untracked = byPath.get("untracked.ts");
    expect(untracked).toMatchObject({
      status: "untracked",
      insertions: 2,
      deletions: 0,
      binary: false,
      truncated: false,
    });
    expect(untracked?.hunks[0]?.lines).toEqual([
      { kind: "add", oldLine: null, newLine: 1, text: "line one" },
      { kind: "add", oldLine: null, newLine: 2, text: "line two" },
    ]);

    const binary = byPath.get("blob.bin");
    expect(binary).toMatchObject({
      status: "untracked",
      binary: true,
      insertions: 0,
      deletions: 0,
      hunks: [],
    });

    expect(result.stats.filesChanged).toBe(result.files.length);
    expect(result.stats.insertions).toBe(5);
    expect(result.stats.deletions).toBe(2);
  });

  it("combines committed changes since baseCommit with working tree and untracked edits", async () => {
    const repo = join(root, "commits");
    const baseSha = await initRepo(repo);

    // Agent makes a commit after baseSha
    await writeFile(join(repo, "committed.ts"), "export const committed = true;\n", "utf8");
    git(repo, ["add", "committed.ts"]);
    git(repo, ["commit", "-m", "agent commit"]);
    const newHead = git(repo, ["rev-parse", "HEAD"]);

    // Plus an uncommitted working tree edit and untracked file
    await writeFile(join(repo, "keep.ts"), "export const a = 99;\nexport const b = 2;\n", "utf8");
    await writeFile(join(repo, "extra.ts"), "export const extra = 1;\n", "utf8");

    const result = await inspectWorkspaceChanges(repo, { baseCommit: baseSha });
    expect(result.available).toBe(true);
    expect(result.baseCommit).toBe(baseSha);
    expect(result.headCommit).toBe(newHead);
    const paths = result.files.map((f) => f.path);
    expect(paths).toContain("committed.ts");
    expect(paths).toContain("keep.ts");
    expect(paths).toContain("extra.ts");
  });

  it("falls back to HEAD when baseCommit is unreachable", async () => {
    const repo = join(root, "unreachable-base");
    const head = await initRepo(repo);
    await writeFile(join(repo, "keep.ts"), "export const a = 7;\nexport const b = 2;\n", "utf8");

    const result = await inspectWorkspaceChanges(repo, { baseCommit: "f".repeat(40) });
    expect(result.available).toBe(true);
    expect(result.baseCommit).toBeNull();
    expect(result.headCommit).toBe(head);
    expect(result.files.map((f) => f.path)).toEqual(["keep.ts"]);
  });

  it("enforces file count, per-file line, and untracked byte caps", async () => {
    const repo = join(root, "bounded");
    await initRepo(repo);

    await writeFile(
      join(repo, "big.txt"),
      `${Array.from({ length: 50 }, (_, i) => `line ${i + 1}`).join("\n")}\n`,
      "utf8",
    );
    await writeFile(join(repo, "u1.txt"), "one\n", "utf8");
    await writeFile(join(repo, "u2.txt"), "two\n", "utf8");

    const lineBounded = await inspectWorkspaceChanges(repo, {
      maxLinesPerFile: 10,
      maxUntrackedBytes: 200,
    });
    const big = lineBounded.files.find((f) => f.path === "big.txt");
    expect(big?.truncated).toBe(true);
    expect(big?.hunks[0]?.lines.length).toBeLessThanOrEqual(10);

    const fileBounded = await inspectWorkspaceChanges(repo, { maxFiles: 2 });
    expect(fileBounded.files).toHaveLength(2);
    expect(fileBounded.stats.truncatedFiles).toBe(1);
    expect(fileBounded.stats.filesChanged).toBe(3);
  });

  it("returns available: false for non-git directories", async () => {
    const plain = join(root, "not-git");
    await mkdir(plain, { recursive: true });
    await writeFile(join(plain, "hello.txt"), "hi\n", "utf8");

    const result = await inspectWorkspaceChanges(plain);
    expect(result.available).toBe(false);
    expect(result.reason).toContain("not a Git repository");
    expect(result.files).toEqual([]);
  });
});

describe("GET /api/runs/:rid/changes HTTP route", () => {
  let root: string;
  let dataDir: string;
  let repoDir: string;
  let server: RunningBrowserServer;
  let cookie: string;
  let currentProject: ProjectView;
  let currentWorkspaceLookup: RunWorkspaceLookup | null;
  let currentSelection: { mode: "project" } | { mode: "new-worktree" } | null;

  function makeStore(): BrowserQueryPort {
    const runSummary: RunSummary = {
      id: RUN_ID,
      projectId: currentProject.id,
      projectName: currentProject.name,
      workflowId: "fix-tests",
      workflowName: "Fix failing tests",
      runNumber: 1,
      kind: "run",
      status: "waiting_approval",
      createdAt: 1_700_000_000_000,
      startedAt: 1_700_000_001_000,
      endedAt: null,
      pauseReason: null,
      costUsd: 0,
      tokens: 0,
      activeMs: 1000,
    };
    return {
      listProjects: () => [currentProject],
      getProject: (id) => (id === currentProject.id ? currentProject : null),
      registerProject: () => currentProject,
      relinkProject: () => currentProject,
      listRuns: () => ({ items: [runSummary], nextCursor: null }),
      getRun: (rid) => (rid === RUN_ID ? runSummary : null),
      getRunWorkspace: (rid) => (rid === RUN_ID ? currentWorkspaceLookup : null),
      runDetail: (rid) =>
        rid === RUN_ID
          ? ({
              run: runSummary,
              view: { executions: {} },
              snapshot: { name: "Fix failing tests", graph: { nodes: [], edges: [] } },
              watermark: 1,
              workspace: currentSelection,
            } as never)
          : null,
      eventsPage: () => ({ events: [], nextAfter: 0, hasMore: false, watermark: 0 }),
      getExecution: () => null,
      executionHistory: () => ({
        runId: RUN_ID,
        path: "" as never,
        attempts: [],
        transcripts: [],
        latestTranscript: null,
      }),
      getOutput: () => null,
      counts: () => ({ runs: 1, activeRuns: 1, inbox: 1 }),
      listApprovals: () => ({ items: [], nextCursor: null }),
      getApproval: () => null,
    };
  }

  function makeController(): BrowserRunControllerPort {
    return {
      startRun: () => ({ runId: RUN_ID, duplicate: false, status: "queued" }),
      cancelRun: () => ({ runId: RUN_ID, status: "cancelled" }),
      resumeRun: () => ({ runId: RUN_ID, status: "running" }),
      resolveApproval: () => ({
        runId: RUN_ID,
        path: "approval" as never,
        decision: "approve",
        note: null,
        by: "user",
        duplicate: false,
        status: "running",
        eventId: 2,
      }),
    };
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "devchestra-changes-http-"));
    dataDir = join(root, "data");
    repoDir = join(root, "repo");
    await mkdir(dataDir, { recursive: true });
    await initRepo(repoDir);

    currentProject = {
      id: "proj-1",
      name: "Repo",
      path: repoDir,
      kind: "git",
      missing: false,
      addedAt: 1_700_000_000_000,
    };
    currentWorkspaceLookup = {
      projectId: "proj-1",
      projectPath: repoDir,
      projectKind: "git",
      baseSha: null,
      workspace: { selection: { mode: "project" }, projectRoot: repoDir },
    };
    currentSelection = { mode: "project" };

    server = await startBrowserServer({
      dataDir,
      store: makeStore(),
      controller: makeController(),
      sessionToken: TOKEN,
      instanceId: "test-changes",
      version: "0.0.0-test",
      port: 0,
      validateResponses: true,
    });
    const login = await fetch(`${server.url}/?t=${TOKEN}`, { redirect: "manual" });
    cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  });

  afterEach(async () => {
    await server.close();
    await rm(root, { recursive: true, force: true });
  });

  it("rejects unauthenticated requests with 401 and unknown runs with 404", async () => {
    const unauth = await fetch(`${server.url}/api/runs/${RUN_ID}/changes`);
    expect(unauth.status).toBe(401);

    const missing = await fetch(`${server.url}/api/runs/${MISSING_RUN_ID}/changes`, {
      headers: { Cookie: cookie },
    });
    expect(missing.status).toBe(404);
  });

  it("returns live project workspace diffs over HTTP", async () => {
    await writeFile(
      join(repoDir, "keep.ts"),
      "export const a = 1;\nexport const b = 200;\n",
      "utf8",
    );
    await writeFile(join(repoDir, "added.test.ts"), "expect(1 + 1).toBe(2);\n", "utf8");

    const res = await fetch(`${server.url}/api/runs/${RUN_ID}/changes`, {
      headers: { Cookie: cookie },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as RunChangesResponse;
    expect(body.available).toBe(true);
    expect(body.stats.filesChanged).toBe(2);
    expect(body.files.map((f) => f.path)).toEqual(["keep.ts", "added.test.ts"]);
  });

  it("resolves a managed new-worktree run inside dataDir using run-workspace.json", async () => {
    const runDir = join(dataDir, "projects", "proj-1", "runs", RUN_ID);
    const wtDir = join(runDir, "worktree");
    await mkdir(runDir, { recursive: true });
    const baseSha = git(repoDir, ["rev-parse", "HEAD"]);
    git(repoDir, ["worktree", "add", "--detach", wtDir, baseSha]);

    await writeFile(
      join(runDir, "run-workspace.json"),
      JSON.stringify({
        version: 1,
        kind: "devchestra.run-workspace",
        projectRoot: repoDir,
        projectRootId: "1:1",
        selection: { mode: "new-worktree" },
        dir: wtDir,
        dirId: "1:2",
        baseSha,
        git: true,
        commonDir: join(repoDir, ".git"),
        commonDirId: "1:3",
      }),
      "utf8",
    );
    currentSelection = { mode: "new-worktree" };
    currentWorkspaceLookup = {
      projectId: "proj-1",
      projectPath: repoDir,
      projectKind: "git",
      baseSha,
      workspace: { selection: { mode: "new-worktree" }, projectRoot: repoDir },
    };

    // Edit and commit inside the worktree
    await writeFile(join(wtDir, "keep.ts"), "export const a = 1;\nexport const b = 999;\n", "utf8");
    git(wtDir, ["add", "keep.ts"]);
    git(wtDir, ["commit", "-m", "worktree edit"]);

    const res = await fetch(`${server.url}/api/runs/${RUN_ID}/changes`, {
      headers: { Cookie: cookie },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as RunChangesResponse;
    expect(body.available).toBe(true);
    expect(body.baseCommit).toBe(baseSha);
    expect(body.files).toHaveLength(1);
    expect(body.files[0]?.path).toBe("keep.ts");
  });

  it("returns 200 available: false when workspace directory is missing on disk", async () => {
    const gone = join(root, "does-not-exist");
    currentProject = { ...currentProject, path: gone };
    currentWorkspaceLookup = {
      projectId: "proj-1",
      projectPath: gone,
      projectKind: "git",
      baseSha: null,
      workspace: { selection: { mode: "project" }, projectRoot: gone },
    };

    const res = await fetch(`${server.url}/api/runs/${RUN_ID}/changes`, {
      headers: { Cookie: cookie },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as RunChangesResponse;
    expect(body.available).toBe(false);
    expect(body.reason).toContain("does not exist");
  });
});
