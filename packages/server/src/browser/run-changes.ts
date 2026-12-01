import { execFile } from "node:child_process";
import { closeSync, constants, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type {
  ChangedFileEntry,
  ChangedFileStatus,
  DiffHunk,
  DiffLine,
  RunChangesResponse,
} from "@devchestra/api";

export const DEFAULT_MAX_FILES = 100;
export const DEFAULT_MAX_LINES_PER_FILE = 400;
export const DEFAULT_MAX_UNTRACKED_BYTES = 64 * 1024;
const GIT_TIMEOUT_MS = 10_000;
const GIT_MAX_BUFFER = 8 * 1024 * 1024;
const PER_FILE_MAX_BUFFER = 512 * 1024;
const BINARY_SNIFF_BYTES = 8 * 1024;
const EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const SHA_RE = /^[0-9a-f]{40,64}$/iu;
const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/u;

export interface InspectWorkspaceOptions {
  baseCommit?: string | null;
  maxFiles?: number;
  maxLinesPerFile?: number;
  maxUntrackedBytes?: number;
}

interface GitResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  code: number | string | null;
  maxBufferExceeded: boolean;
}

function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.toUpperCase().startsWith("GIT_")) env[key] = value;
  }
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_OPTIONAL_LOCKS = "0";
  env.GIT_CONFIG_NOSYSTEM = "1";
  return env;
}

function runGit(
  cwd: string,
  args: readonly string[],
  maxBuffer = GIT_MAX_BUFFER,
): Promise<GitResult> {
  return new Promise((resolveResult) => {
    execFile(
      "git",
      [
        "--no-optional-locks",
        "-C",
        cwd,
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "submodule.recurse=false",
        "-c",
        "core.quotepath=false",
        ...args,
      ],
      {
        encoding: "utf8",
        timeout: GIT_TIMEOUT_MS,
        killSignal: "SIGKILL",
        maxBuffer,
        env: gitEnv(),
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resolveResult({
            ok: true,
            stdout: stdout ?? "",
            stderr: stderr ?? "",
            code: 0,
            maxBufferExceeded: false,
          });
          return;
        }
        const errCode = (error as NodeJS.ErrnoException & { code?: number | string }).code ?? null;
        const maxBufferExceeded = errCode === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
        resolveResult({
          ok: false,
          stdout: stdout ?? "",
          stderr: stderr ?? error.message,
          code: errCode,
          maxBufferExceeded,
        });
      },
    );
  });
}

function stripCr(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replace(/\\([\\"])/gu, "$1")
      .replace(/\\t/gu, "\t")
      .replace(/\\n/gu, "\n");
  }
  return trimmed;
}

function stripPrefix(raw: string, prefix: "a/" | "b/"): string {
  const clean = unquoteGitPath(raw);
  return clean.startsWith(prefix) ? clean.slice(prefix.length) : clean;
}

function parseDiffGitHeader(line: string): { oldPath: string; newPath: string } | null {
  if (!line.startsWith("diff --git ")) return null;
  const rest = line.slice("diff --git ".length);
  // Quoted form: "a/..." "b/..."
  if (rest.startsWith('"')) {
    const match = /^"a\/((?:[^"\\]|\\.)*)" "b\/((?:[^"\\]|\\.)*)"$/u.exec(rest);
    if (match?.[1] !== undefined && match[2] !== undefined) {
      return {
        oldPath: unquoteGitPath(`"${match[1]}"`),
        newPath: unquoteGitPath(`"${match[2]}"`),
      };
    }
  }
  // Standard form: a/<path> b/<path>. When not renamed, both halves are identical.
  if (rest.startsWith("a/")) {
    const body = rest.slice(2);
    const marker = " b/";
    let idx = body.indexOf(marker);
    while (idx !== -1) {
      const left = body.slice(0, idx);
      const right = body.slice(idx + marker.length);
      if (left === right) return { oldPath: left, newPath: right };
      idx = body.indexOf(marker, idx + 1);
    }
    const first = body.indexOf(marker);
    if (first !== -1) {
      return { oldPath: body.slice(0, first), newPath: body.slice(first + marker.length) };
    }
  }
  return null;
}

/** Parse unified `git diff` output into structured file entries with line numbers. */
export function parseUnifiedDiff(
  diffText: string,
  options: { maxFiles?: number; maxLinesPerFile?: number } = {},
): { files: ChangedFileEntry[]; truncatedFiles: number } {
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
  const maxLinesPerFile = options.maxLinesPerFile ?? DEFAULT_MAX_LINES_PER_FILE;
  if (diffText.trim() === "") return { files: [], truncatedFiles: 0 };

  const rawLines = diffText.split("\n");
  const blocks: string[][] = [];
  let current: string[] | null = null;
  for (const raw of rawLines) {
    const line = stripCr(raw);
    if (line.startsWith("diff --git ")) {
      if (current !== null) blocks.push(current);
      current = [line];
    } else if (current !== null) {
      current.push(line);
    }
  }
  if (current !== null) blocks.push(current);

  const files: ChangedFileEntry[] = [];
  let truncatedFiles = 0;

  for (const block of blocks) {
    if (files.length >= maxFiles) {
      truncatedFiles += 1;
      continue;
    }
    const parsed = parseSingleFileBlock(block, maxLinesPerFile);
    if (parsed !== null) files.push(parsed);
  }

  return { files, truncatedFiles };
}

function parseSingleFileBlock(
  lines: readonly string[],
  maxLinesPerFile: number,
): ChangedFileEntry | null {
  const headerLine = lines[0];
  if (headerLine === undefined) return null;

  const headerPaths = parseDiffGitHeader(headerLine);
  let oldPath = headerPaths?.oldPath ?? "";
  let newPath = headerPaths?.newPath ?? "";
  let status: ChangedFileStatus = "modified";
  let binary = false;
  let truncated = false;
  let insertions = 0;
  let deletions = 0;
  let emittedLines = 0;
  const hunks: DiffHunk[] = [];

  let i = 1;
  // Parse file metadata lines until the first hunk or end of block.
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (line.startsWith("@@ ")) break;
    if (line.startsWith("new file mode ")) {
      status = "added";
    } else if (line.startsWith("deleted file mode ")) {
      status = "deleted";
    } else if (line.startsWith("rename from ")) {
      status = "renamed";
      oldPath = unquoteGitPath(line.slice("rename from ".length));
    } else if (line.startsWith("rename to ")) {
      status = "renamed";
      newPath = unquoteGitPath(line.slice("rename to ".length));
    } else if (line.startsWith("--- ")) {
      const value = line.slice(4);
      if (value !== "/dev/null" && oldPath === "") {
        oldPath = stripPrefix(value, "a/");
      } else if (value !== "/dev/null" && status !== "renamed") {
        oldPath = stripPrefix(value, "a/");
      }
    } else if (line.startsWith("+++ ")) {
      const value = line.slice(4);
      if (value !== "/dev/null") {
        newPath = stripPrefix(value, "b/");
      }
    } else if (
      (line.startsWith("Binary files ") && line.endsWith(" differ")) ||
      line === "GIT binary patch"
    ) {
      binary = true;
    }
    i += 1;
  }

  const finalPath = status === "deleted" ? oldPath || newPath : newPath || oldPath;
  if (finalPath === "") return null;

  if (!binary) {
    while (i < lines.length) {
      const line = lines[i] ?? "";
      const match = HUNK_HEADER_RE.exec(line);
      if (match === null) {
        i += 1;
        continue;
      }
      const oldStart = Number.parseInt(match[1] ?? "0", 10);
      const oldLines = match[2] === undefined ? 1 : Number.parseInt(match[2], 10);
      const newStart = Number.parseInt(match[3] ?? "0", 10);
      const newLines = match[4] === undefined ? 1 : Number.parseInt(match[4], 10);
      let oldCursor = oldStart;
      let newCursor = newStart;
      let oldRemaining = oldLines;
      let newRemaining = newLines;
      const hunkLines: DiffLine[] = [];
      i += 1;

      while (i < lines.length) {
        const raw = lines[i] ?? "";
        if (raw.startsWith("@@ ")) break;
        if (raw.startsWith("\\")) {
          if (emittedLines < maxLinesPerFile) {
            hunkLines.push({ kind: "meta", oldLine: null, newLine: null, text: raw });
            emittedLines += 1;
          } else {
            truncated = true;
          }
          i += 1;
          continue;
        }
        if (oldRemaining <= 0 && newRemaining <= 0) {
          i += 1;
          continue;
        }
        const prefix = raw[0];
        if (prefix === "+") {
          insertions += 1;
          if (emittedLines < maxLinesPerFile) {
            hunkLines.push({
              kind: "add",
              oldLine: null,
              newLine: newCursor,
              text: raw.slice(1),
            });
            emittedLines += 1;
          } else {
            truncated = true;
          }
          newCursor += 1;
          newRemaining = Math.max(0, newRemaining - 1);
        } else if (prefix === "-") {
          deletions += 1;
          if (emittedLines < maxLinesPerFile) {
            hunkLines.push({
              kind: "del",
              oldLine: oldCursor,
              newLine: null,
              text: raw.slice(1),
            });
            emittedLines += 1;
          } else {
            truncated = true;
          }
          oldCursor += 1;
          oldRemaining = Math.max(0, oldRemaining - 1);
        } else if (prefix === " " || raw === "") {
          if (emittedLines < maxLinesPerFile) {
            hunkLines.push({
              kind: "context",
              oldLine: oldCursor,
              newLine: newCursor,
              text: prefix === " " ? raw.slice(1) : "",
            });
            emittedLines += 1;
          } else {
            truncated = true;
          }
          oldCursor += 1;
          newCursor += 1;
          oldRemaining = Math.max(0, oldRemaining - 1);
          newRemaining = Math.max(0, newRemaining - 1);
        }
        i += 1;
      }

      if (hunkLines.length > 0) {
        hunks.push({
          header: line,
          oldStart,
          oldLines,
          newStart,
          newLines,
          lines: hunkLines,
        });
      }
    }
  }

  return {
    path: finalPath,
    ...(status === "renamed" && oldPath !== "" && oldPath !== finalPath ? { oldPath } : {}),
    status,
    insertions,
    deletions,
    binary,
    truncated,
    hunks,
  };
}

function within(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function looksBinary(buffer: Buffer, length: number): boolean {
  const limit = Math.min(length, BINARY_SNIFF_BYTES);
  for (let idx = 0; idx < limit; idx += 1) {
    if (buffer[idx] === 0) return true;
  }
  return false;
}

/** Synthesize a bounded unified-diff entry for a single untracked file. */
export function synthesizeUntrackedFile(
  workspaceRoot: string,
  relPath: string,
  options: { maxLinesPerFile?: number; maxBytes?: number } = {},
): ChangedFileEntry | null {
  const maxLinesPerFile = options.maxLinesPerFile ?? DEFAULT_MAX_LINES_PER_FILE;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_UNTRACKED_BYTES;
  if (relPath === "" || relPath.includes("\0")) return null;

  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync.native(workspaceRoot);
  } catch {
    return null;
  }
  const fullPath = resolve(canonicalRoot, relPath);
  if (!within(canonicalRoot, fullPath)) return null;

  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(fullPath);
  } catch {
    return null;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) return null;

  let realFile: string;
  try {
    realFile = realpathSync.native(fullPath);
  } catch {
    return null;
  }
  if (!within(canonicalRoot, realFile)) return null;

  const buffer = Buffer.allocUnsafe(Math.min(stat.size, maxBytes + 1));
  let bytesRead = 0;
  let fd: number;
  try {
    fd = openSync(realFile, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch {
    return null;
  }
  try {
    while (bytesRead < buffer.length) {
      const n = readSync(fd, buffer, bytesRead, buffer.length - bytesRead, bytesRead);
      if (n <= 0) break;
      bytesRead += n;
    }
  } finally {
    closeSync(fd);
  }

  if (looksBinary(buffer, bytesRead)) {
    return {
      path: relPath,
      status: "untracked",
      insertions: 0,
      deletions: 0,
      binary: true,
      truncated: false,
      hunks: [],
    };
  }

  if (bytesRead === 0) {
    return {
      path: relPath,
      status: "untracked",
      insertions: 0,
      deletions: 0,
      binary: false,
      truncated: false,
      hunks: [],
    };
  }

  let truncated = stat.size > maxBytes || bytesRead > maxBytes;
  const sliceLen = Math.min(bytesRead, maxBytes);
  const text = buffer.subarray(0, sliceLen).toString("utf8");
  const rawLines = text.split("\n");
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }
  const normalized = rawLines.map(stripCr);
  const insertions = normalized.length;
  let shown = normalized;
  if (shown.length > maxLinesPerFile) {
    shown = shown.slice(0, maxLinesPerFile);
    truncated = true;
  }

  const lines: DiffLine[] = shown.map((lineText, index) => ({
    kind: "add",
    oldLine: null,
    newLine: index + 1,
    text: lineText,
  }));

  const hunks: DiffHunk[] =
    lines.length === 0
      ? []
      : [
          {
            header: `@@ -0,0 +1,${lines.length} @@`,
            oldStart: 0,
            oldLines: 0,
            newStart: 1,
            newLines: lines.length,
            lines,
          },
        ];

  return {
    path: relPath,
    status: "untracked",
    insertions,
    deletions: 0,
    binary: false,
    truncated,
    hunks,
  };
}

interface NameStatusEntry {
  status: ChangedFileStatus;
  path: string;
  oldPath?: string;
}

function parseNameStatusZ(stdout: string): NameStatusEntry[] {
  const tokens = stdout.split("\0");
  const entries: NameStatusEntry[] = [];
  let idx = 0;
  while (idx < tokens.length) {
    const code = tokens[idx] ?? "";
    idx += 1;
    if (code === "") continue;
    const tag = code[0];
    if (tag === "R" || tag === "C") {
      const oldPath = tokens[idx] ?? "";
      const newPath = tokens[idx + 1] ?? "";
      idx += 2;
      if (newPath !== "") {
        entries.push({
          status: tag === "R" ? "renamed" : "added",
          path: newPath,
          ...(tag === "R" && oldPath !== "" ? { oldPath } : {}),
        });
      }
    } else {
      const filePath = tokens[idx] ?? "";
      idx += 1;
      if (filePath === "") continue;
      const status: ChangedFileStatus =
        tag === "A" ? "added" : tag === "D" ? "deleted" : "modified";
      entries.push({ status, path: filePath });
    }
  }
  return entries;
}

/** Fallback when full `git diff` exceeds maxBuffer: diff files individually with caps. */
async function fallbackDiffByFile(
  workspaceDir: string,
  diffArgsBase: readonly string[],
  maxFiles: number,
  maxLinesPerFile: number,
): Promise<{ files: ChangedFileEntry[]; truncatedFiles: number }> {
  const list = await runGit(workspaceDir, [...diffArgsBase, "--name-status", "-z"], GIT_MAX_BUFFER);
  if (!list.ok) return { files: [], truncatedFiles: 0 };
  const entries = parseNameStatusZ(list.stdout);
  const files: ChangedFileEntry[] = [];
  let truncatedFiles = 0;

  for (const entry of entries) {
    if (files.length >= maxFiles) {
      truncatedFiles += 1;
      continue;
    }
    const pathArgs =
      entry.oldPath !== undefined ? ["--", entry.oldPath, entry.path] : ["--", entry.path];
    const single = await runGit(
      workspaceDir,
      [
        ...diffArgsBase,
        "--no-color",
        "--no-ext-diff",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        "--unified=3",
        ...pathArgs,
      ],
      PER_FILE_MAX_BUFFER,
    );
    if (single.ok) {
      const parsed = parseUnifiedDiff(single.stdout, { maxFiles: 1, maxLinesPerFile });
      const first = parsed.files[0];
      if (first !== undefined) {
        files.push(first);
        continue;
      }
    }
    files.push({
      path: entry.path,
      ...(entry.oldPath === undefined ? {} : { oldPath: entry.oldPath }),
      status: entry.status,
      insertions: 0,
      deletions: 0,
      binary: false,
      truncated: true,
      hunks: [],
    });
  }

  return { files, truncatedFiles };
}

export function unavailableChanges(reason: string, workspacePath?: string): RunChangesResponse {
  return {
    available: false,
    reason,
    ...(workspacePath === undefined ? {} : { workspacePath }),
    branch: null,
    baseCommit: null,
    headCommit: null,
    stats: { filesChanged: 0, insertions: 0, deletions: 0, truncatedFiles: 0 },
    files: [],
  };
}

/**
 * Strictly read-only inspection of a run's workspace git diff (tracked changes
 * relative to reachable baseCommit or HEAD, plus untracked non-ignored files).
 */
export async function inspectWorkspaceChanges(
  workspaceDir: string,
  options: InspectWorkspaceOptions = {},
): Promise<RunChangesResponse> {
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
  const maxLinesPerFile = options.maxLinesPerFile ?? DEFAULT_MAX_LINES_PER_FILE;
  const maxUntrackedBytes = options.maxUntrackedBytes ?? DEFAULT_MAX_UNTRACKED_BYTES;

  const inside = await runGit(workspaceDir, ["rev-parse", "--is-inside-work-tree"]);
  if (!inside.ok || inside.stdout.trim() !== "true") {
    return unavailableChanges("Workspace is not a Git repository.", workspaceDir);
  }

  const [branchRes, headRes] = await Promise.all([
    runGit(workspaceDir, ["symbolic-ref", "--quiet", "--short", "HEAD"]),
    runGit(workspaceDir, ["rev-parse", "--verify", "HEAD^{commit}"]),
  ]);

  const branch = branchRes.ok && branchRes.stdout.trim() !== "" ? branchRes.stdout.trim() : null;
  const headCommit =
    headRes.ok && SHA_RE.test(headRes.stdout.trim()) ? headRes.stdout.trim() : null;

  let reachableBase: string | null = null;
  const candidateBase = options.baseCommit?.trim() ?? "";
  if (candidateBase !== "" && SHA_RE.test(candidateBase)) {
    const check = await runGit(workspaceDir, ["cat-file", "-t", candidateBase]);
    if (check.ok && check.stdout.trim() === "commit") {
      reachableBase = candidateBase;
    }
  }

  const diffTarget = reachableBase ?? headCommit ?? EMPTY_TREE_SHA;
  const diffArgsBase = ["diff", "-M", diffTarget];

  const [diffRes, untrackedRes] = await Promise.all([
    runGit(workspaceDir, [
      ...diffArgsBase,
      "--no-color",
      "--no-ext-diff",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      "--unified=3",
    ]),
    runGit(workspaceDir, ["ls-files", "--others", "--exclude-standard", "-z"]),
  ]);

  let files: ChangedFileEntry[];
  let truncatedFiles = 0;

  if (diffRes.ok) {
    const parsed = parseUnifiedDiff(diffRes.stdout, { maxFiles, maxLinesPerFile });
    files = parsed.files;
    truncatedFiles = parsed.truncatedFiles;
  } else if (diffRes.maxBufferExceeded) {
    const fallback = await fallbackDiffByFile(
      workspaceDir,
      diffArgsBase,
      maxFiles,
      maxLinesPerFile,
    );
    files = fallback.files;
    truncatedFiles = fallback.truncatedFiles;
  } else if (headCommit === null && reachableBase === null) {
    // Unborn repository where EMPTY_TREE_SHA failed (e.g. sha256 object format): inspect staged diff.
    const cached = await runGit(workspaceDir, [
      "diff",
      "--cached",
      "-M",
      "--no-color",
      "--no-ext-diff",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      "--unified=3",
    ]);
    const parsed = cached.ok
      ? parseUnifiedDiff(cached.stdout, { maxFiles, maxLinesPerFile })
      : { files: [], truncatedFiles: 0 };
    files = parsed.files;
    truncatedFiles = parsed.truncatedFiles;
  } else {
    return unavailableChanges("Could not inspect Git diff for this workspace.", workspaceDir);
  }

  const seenPaths = new Set(files.map((entry) => entry.path));
  if (untrackedRes.ok && untrackedRes.stdout.length > 0) {
    const untrackedPaths = untrackedRes.stdout.split("\0").filter((entry) => entry !== "");
    for (const relPath of untrackedPaths) {
      if (seenPaths.has(relPath)) continue;
      if (files.length >= maxFiles) {
        truncatedFiles += 1;
        continue;
      }
      const entry = synthesizeUntrackedFile(workspaceDir, relPath, {
        maxLinesPerFile,
        maxBytes: maxUntrackedBytes,
      });
      if (entry !== null) {
        files.push(entry);
        seenPaths.add(relPath);
      }
    }
  }

  let insertions = 0;
  let deletions = 0;
  for (const file of files) {
    insertions += file.insertions;
    deletions += file.deletions;
  }

  return {
    available: true,
    workspacePath: workspaceDir,
    branch,
    baseCommit: reachableBase,
    headCommit,
    stats: {
      filesChanged: files.length + truncatedFiles,
      insertions,
      deletions,
      truncatedFiles,
    },
    files,
  };
}
