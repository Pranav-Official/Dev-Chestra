import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import {
  DevChestraError as CoreDevChestraError,
  err,
  ok,
  type Result,
  SOURCE_MANIFEST_FILE,
} from "@devchestra/core";
/**
 * Structural mirror of the engine's launch provenance / asset port. The
 * server bundle service deliberately does not depend on the engine package;
 * CLI composition assigns this shape to the engine ports and typechecks the
 * compatibility there.
 */
export interface BundleRunProvenance {
  sourceBindingId: string;
  workflowId: string;
  workflowSourceId?: string | null;
  sourceAlias?: string | null;
  bundleDigest: string;
  executionRevision: string;
  layoutVersion?: number;
  workflowRelativePath?: string | null;
}

export interface WorkflowResolveContext {
  sourceBindingId?: string;
  bundleDigest?: string;
  alias?: string | null;
}

/** Same-source child reference rule (mirrors the engine freeze walker). */
export function parseChildWorkflowRef(ref: string, parentAlias: string | null | undefined): string {
  const cut = ref.indexOf(":");
  if (cut === -1) return ref;
  const alias = ref.slice(0, cut);
  const bare = ref.slice(cut + 1);
  if (
    parentAlias === null ||
    parentAlias === undefined ||
    parentAlias === "" ||
    alias !== parentAlias
  ) {
    throw new DevChestraError(
      "E_WORKFLOW_INVALID",
      `Cross-source workflow call '${ref}' is not supported; child workflows must belong to the parent's source`,
      { ref, parentAlias: parentAlias ?? null },
    );
  }
  if (!/^[a-z0-9-]{1,64}$/u.test(bare)) {
    throw new DevChestraError(
      "E_WORKFLOW_INVALID",
      `Workflow call '${ref}' has an invalid workflow id`,
      {
        ref,
      },
    );
  }
  return bare;
}

import {
  hashWorkflow,
  type NormalizedWorkflow,
  normalizeWorkflow,
  parseWorkflowJson,
  validateWorkflow,
  type WorkflowFile,
  workflowNodes,
} from "@devchestra/schema";
import type { Store } from "@devchestra/store";
import { DevChestraError } from "../errors.js";
import { sha256Hex, stableStringify } from "../hash.js";

const execFileAsync = promisify(execFile);

export const BUNDLE_LAYOUT_VERSION = 1;
export const MAX_BUNDLE_FILES = 2000;
export const MAX_BUNDLE_TOTAL_BYTES = 64 * 1024 * 1024;
export const MAX_BUNDLE_FILE_BYTES = 16 * 1024 * 1024;
const MAX_PATH_LENGTH = 1024;
const CAPTURE_ATTEMPTS = 3;

export interface SourceLayout {
  kind: "manifest" | "builtin-convention";
  version: 1;
  workflowsDir: string;
  bundlePaths: string[];
}

export interface BundleFileEntry {
  path: string;
  sha256: string;
  bytes: number;
  mode: number;
  executable: boolean;
}

export interface BundleManifest {
  layoutVersion: 1;
  layout: SourceLayout;
  files: BundleFileEntry[];
  totalBytes: number;
  git: { head: string | null; dirty: boolean | null };
}

export interface BundleLimits {
  maxFiles?: number;
  maxTotalBytes?: number;
  maxFileBytes?: number;
}

export interface CapturedFile {
  entry: BundleFileEntry;
  bytes: Buffer;
}

export interface CapturedSource {
  sourceRoot: string;
  layout: SourceLayout;
  files: CapturedFile[];
  manifest: BundleManifest;
  bundleDigest: string;
}

export interface PreparedWorkflowFile {
  id: string;
  normalized: NormalizedWorkflow;
  hash: string;
  text: string;
  workflowRelPath: string;
}

export interface PreparedWorkflowExecution {
  layout: SourceLayout;
  manifest: BundleManifest;
  bundleDigest: string;
  executionRevision: string;
  workflowHash: string;
  root: PreparedWorkflowFile;
  dependencies: Record<string, NormalizedWorkflow>;
  provenance: BundleRunProvenance;
  /** Staged file texts keyed by bundle-relative POSIX path. Immutable after prepare. */
  stagedTexts: Readonly<Record<string, string>>;
  resolver: (
    projectId: string,
    workflowId: string,
    context?: WorkflowResolveContext,
  ) => Promise<
    Result<{ id: string; normalized: unknown; hash: string; text: string }, CoreDevChestraError>
  >;
}

export interface WorkflowBundleAssetPort {
  materialize(request: {
    bundleDigest: string;
    runId: string;
    dataDir: string;
  }): Promise<Result<{ workflowDir: string; runDataDir: string }, CoreDevChestraError>>;
  verify?(request: {
    bundleDigest: string;
    workflowDir: string;
  }): Promise<Result<true, CoreDevChestraError>>;
}

export interface WorkflowBundleStorePort {
  put(input: { digest: string; executionRevision: string; manifest: unknown }): unknown;
  get(digest: string): { digest: string; executionRevision: string } | null;
  list(): Array<{ digest: string }>;
  referencedDigests(): string[];
  remove(digest: string): void;
}

export interface WorkflowBundleServiceDeps {
  dataDir: string;
  store?: Pick<Store, "workflowBundles"> | { workflowBundles: WorkflowBundleStorePort };
  limits?: BundleLimits;
}

const CREDENTIAL_NAME =
  /^(?:\.env(?:\..*)?|id_rsa(?:\..*)?|id_ed25519(?:\..*)?|credentials(?:\..*)?|.*\.(?:pem|key|p12|pfx|kdbx))$/iu;

function forbidden(message: string): DevChestraError {
  return new DevChestraError("E_FORBIDDEN_PATH", message);
}

function toPosix(rel: string): string {
  return sep === "/" ? rel : rel.split(sep).join("/");
}

function isContained(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** Strict relative POSIX path used by manifests and bundle entries. */
export function assertBundleRelPath(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 512) {
    throw new DevChestraError("E_VALIDATION", `${field} must be a non-empty relative path.`);
  }
  if (value.includes("\0") || value.includes("\\") || isAbsolute(value)) {
    throw new DevChestraError("E_VALIDATION", `${field} must be a clean relative POSIX path.`);
  }
  const segments = value.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      throw new DevChestraError(
        "E_VALIDATION",
        `${field} must not contain empty, '.' or '..' segments.`,
      );
    }
    if (segment === ".git") {
      throw forbidden(`${field} must not reference '.git'.`);
    }
  }
  return value;
}

function assertNoCollisions(paths: readonly string[], field: string): void {
  const seen = new Set<string>();
  for (const path of paths) {
    const key = path.toLowerCase();
    if (seen.has(key)) {
      throw new DevChestraError(
        "E_VALIDATION",
        `${field} contains a duplicate or case-colliding path '${path}'.`,
      );
    }
    seen.add(key);
  }
}

/** Parse + validate `devchestra-source.json` bytes into a layout. */
export function parseSourceManifest(bytes: Buffer): SourceLayout {
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString("utf8")) as unknown;
  } catch {
    throw new DevChestraError("E_VALIDATION", `${SOURCE_MANIFEST_FILE} is not valid JSON.`);
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new DevChestraError("E_VALIDATION", `${SOURCE_MANIFEST_FILE} must be a JSON object.`);
  }
  const record = raw as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== "version" && key !== "workflowsDir" && key !== "bundlePaths") {
      throw new DevChestraError(
        "E_VALIDATION",
        `${SOURCE_MANIFEST_FILE} has unknown key '${key}'.`,
      );
    }
  }
  if (record.version !== 1) {
    throw new DevChestraError("E_VALIDATION", `${SOURCE_MANIFEST_FILE} version must be 1.`);
  }
  const workflowsDir = assertBundleRelPath(record.workflowsDir, "workflowsDir");
  if (workflowsDir === ".") {
    throw new DevChestraError(
      "E_VALIDATION",
      "workflowsDir must name a directory below the source root.",
    );
  }
  if (!Array.isArray(record.bundlePaths) || record.bundlePaths.length === 0) {
    throw new DevChestraError("E_VALIDATION", "bundlePaths must be a non-empty array.");
  }
  const bundlePaths = record.bundlePaths.map((entry, index) =>
    entry === "." ? "." : assertBundleRelPath(entry, `bundlePaths[${index}]`),
  );
  assertNoCollisions(bundlePaths, "bundlePaths");
  const covered = bundlePaths.some(
    (base) => base === "." || workflowsDir === base || workflowsDir.startsWith(`${base}/`),
  );
  if (!covered) {
    throw new DevChestraError(
      "E_VALIDATION",
      "workflowsDir must be covered by at least one bundlePath.",
    );
  }
  return { kind: "manifest", version: 1, workflowsDir, bundlePaths };
}

export function legacyLayout(): SourceLayout {
  return {
    kind: "builtin-convention",
    version: 1,
    workflowsDir: ".devchestra/workflows",
    bundlePaths: [".devchestra/workflows"],
  };
}

/** Execution revision: bundle digest (assets) + root definition hash + layout. */
export function executionRevisionFor(input: {
  bundleDigest: string;
  rootWorkflowHash: string;
  layoutVersion: number;
}): string {
  return createHash("sha256")
    .update(
      stableStringify({
        bundleDigest: input.bundleDigest,
        layoutVersion: input.layoutVersion,
        rootWorkflowHash: input.rootWorkflowHash,
      }),
    )
    .digest("hex");
}

export class WorkflowBundleService {
  readonly #dataDir: string;
  readonly #store: WorkflowBundleStorePort | undefined;
  readonly #limits: Required<BundleLimits>;

  constructor(deps: WorkflowBundleServiceDeps) {
    this.#dataDir = deps.dataDir;
    const bundles = (deps.store as { workflowBundles?: WorkflowBundleStorePort } | undefined)
      ?.workflowBundles;
    this.#store = bundles;
    this.#limits = {
      maxFiles: deps.limits?.maxFiles ?? MAX_BUNDLE_FILES,
      maxTotalBytes: deps.limits?.maxTotalBytes ?? MAX_BUNDLE_TOTAL_BYTES,
      maxFileBytes: deps.limits?.maxFileBytes ?? MAX_BUNDLE_FILE_BYTES,
    };
  }

  canonicalDir(digest: string): string {
    return join(this.#dataDir, "workflow-bundles", digest);
  }

  private runDir(runId: string): string {
    return join(this.#dataDir, "workflow-assets", "runs", runId);
  }

  private runDataDir(runId: string): string {
    return join(this.#dataDir, "runs", runId, "data");
  }

  /** Resolve the layout for a source root (manifest file wins when present). */
  readLayout(sourceRoot: string): SourceLayout {
    const manifestPath = join(sourceRoot, SOURCE_MANIFEST_FILE);
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(manifestPath);
    } catch {
      return legacyLayout();
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw forbidden(`${SOURCE_MANIFEST_FILE} must be a regular file, not a symlink.`);
    }
    if (stat.size > 256 * 1024) {
      throw new DevChestraError("E_PAYLOAD_TOO_LARGE", `${SOURCE_MANIFEST_FILE} exceeds 256 KiB.`);
    }
    return parseSourceManifest(readFileCapped(manifestPath, 256 * 1024));
  }

  /**
   * Capture the declared bundle from a local checkout. Actual dirty bytes are
   * snapshotted; Git state is metadata only. A second verification pass
   * detects concurrent edits (bounded retries, then E_CONFLICT).
   */
  async captureSource(
    sourceRootInput: string,
    options: { layout?: SourceLayout } = {},
  ): Promise<CapturedSource> {
    const sourceRoot = realpathSync.native(sourceRootInput);
    const rootStat = lstatSync(sourceRoot);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw forbidden("Workflow source root must be a real directory, not a symlink.");
    }
    const layout = options.layout ?? this.readLayout(sourceRoot);
    let lastError: unknown;
    for (let attempt = 0; attempt < CAPTURE_ATTEMPTS; attempt += 1) {
      try {
        const captured = this.#captureOnce(sourceRoot, layout);
        const verify = this.#captureOnce(sourceRoot, layout);
        if (!sameCapture(captured, verify)) {
          throw new DevChestraError(
            "E_CONFLICT",
            "Workflow source changed while its bundle was being captured; retry the operation.",
          );
        }
        const manifest: BundleManifest = {
          layoutVersion: BUNDLE_LAYOUT_VERSION,
          layout,
          files: captured.map((file) => file.entry),
          totalBytes: captured.reduce((sum, file) => sum + file.entry.bytes, 0),
          git: await readGitMetadata(sourceRoot),
        };
        const bundleDigest = createHash("sha256").update(stableStringify(manifest)).digest("hex");
        return { sourceRoot, layout, files: captured, manifest, bundleDigest };
      } catch (error) {
        lastError = error;
        if (!(error instanceof DevChestraError) || error.code !== "E_CONFLICT") throw error;
      }
    }
    throw lastError;
  }

  #captureOnce(sourceRoot: string, layout: SourceLayout): CapturedFile[] {
    const files: CapturedFile[] = [];
    const seenRel = new Map<string, string>(); // rel -> "dev:ino"
    const seenLower = new Map<string, string>();
    let totalBytes = 0;
    const visit = (absPath: string): void => {
      const rel = toPosix(relative(sourceRoot, absPath));
      if (rel.length > MAX_PATH_LENGTH) {
        throw new DevChestraError("E_PAYLOAD_TOO_LARGE", `Bundle path '${rel}' is too long.`);
      }
      const segments = rel.split("/");
      if (segments.includes(".git")) {
        throw forbidden(`Bundle path '${rel}' is inside '.git'.`);
      }
      const name = basename(absPath);
      if (CREDENTIAL_NAME.test(name)) {
        throw forbidden(`Bundle file '${rel}' looks like a credential file and is never bundled.`);
      }
      let stat: ReturnType<typeof lstatSync>;
      try {
        stat = lstatSync(absPath);
      } catch {
        throw new DevChestraError(
          "E_NOT_FOUND",
          `Bundle path '${rel}' disappeared during capture.`,
        );
      }
      if (stat.isSymbolicLink()) {
        throw forbidden(`Bundle path '${rel}' is a symlink; symlinks are not frozen.`);
      }
      if (stat.isDirectory()) {
        // A nested checkout/submodule inside a declared directory is not a
        // plain support file: reject it instead of following git metadata.
        if (rel !== "") {
          try {
            lstatSync(join(absPath, ".git"));
            throw forbidden(
              `Bundle directory '${rel}' contains a nested Git checkout or submodule; submodules are not frozen.`,
            );
          } catch (error) {
            if (error instanceof DevChestraError) throw error;
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          }
        }
        let entries: import("node:fs").Dirent[];
        try {
          entries = readdirSync(absPath, { withFileTypes: true });
        } catch {
          throw forbidden(`Bundle directory '${rel}' cannot be read.`);
        }
        entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        for (const entry of entries) {
          // Repository metadata is never part of a bundle, even when a
          // manifest declares the source root (".") as a bundle path.
          if (entry.name === ".git") continue;
          visit(join(absPath, entry.name));
        }
        return;
      }
      if (!stat.isFile()) {
        throw forbidden(`Bundle path '${rel}' is not a regular file.`);
      }
      if (stat.nlink > 1) {
        throw forbidden(`Bundle file '${rel}' is hard-linked; hard links are not frozen.`);
      }
      const inodeKey = `${stat.dev}:${stat.ino}`;
      const lowerKey = rel.toLowerCase();
      const priorLower = seenLower.get(lowerKey);
      if (priorLower !== undefined && priorLower !== rel) {
        throw new DevChestraError(
          "E_VALIDATION",
          `Bundle paths '${priorLower}' and '${rel}' collide case-insensitively.`,
        );
      }
      if (seenRel.has(rel)) {
        if (seenRel.get(rel) !== inodeKey) {
          throw new DevChestraError(
            "E_VALIDATION",
            `Bundle path '${rel}' was captured twice differently.`,
          );
        }
        return; // overlapping bundlePaths naming the same file
      }
      if (files.length >= this.#limits.maxFiles) {
        throw new DevChestraError(
          "E_PAYLOAD_TOO_LARGE",
          `Workflow bundle exceeds ${this.#limits.maxFiles} files.`,
        );
      }
      if (stat.size > this.#limits.maxFileBytes) {
        throw new DevChestraError(
          "E_PAYLOAD_TOO_LARGE",
          `Bundle file '${rel}' exceeds the per-file limit.`,
        );
      }
      totalBytes += stat.size;
      if (totalBytes > this.#limits.maxTotalBytes) {
        throw new DevChestraError(
          "E_PAYLOAD_TOO_LARGE",
          `Workflow bundle exceeds ${this.#limits.maxTotalBytes} total bytes.`,
        );
      }
      const bytes = readFileCapped(absPath, this.#limits.maxFileBytes);
      const after = lstatSync(absPath);
      if (
        after.dev !== stat.dev ||
        after.ino !== stat.ino ||
        after.size !== stat.size ||
        after.mtimeMs !== stat.mtimeMs ||
        after.isSymbolicLink()
      ) {
        throw new DevChestraError(
          "E_CONFLICT",
          `Bundle file '${rel}' changed while it was being read.`,
        );
      }
      const mode = stat.mode & 0o777;
      seenRel.set(rel, inodeKey);
      seenLower.set(lowerKey, rel);
      files.push({
        entry: {
          path: rel,
          sha256: sha256Hex(bytes),
          bytes: bytes.length,
          mode,
          executable: (mode & 0o111) !== 0,
        },
        bytes,
      });
    };
    for (const bundlePath of layout.bundlePaths) {
      const abs = bundlePath === "." ? sourceRoot : join(sourceRoot, ...bundlePath.split("/"));
      if (!isContained(sourceRoot, abs)) {
        throw forbidden(`Bundle path '${bundlePath}' escapes the source root.`);
      }
      try {
        lstatSync(abs);
      } catch {
        throw new DevChestraError(
          "E_NOT_FOUND",
          `Declared bundle path '${bundlePath}' does not exist in the workflow source.`,
        );
      }
      visit(abs);
    }
    files.sort((a, b) => (a.entry.path < b.entry.path ? -1 : a.entry.path > b.entry.path ? 1 : 0));
    return files;
  }

  /**
   * Publish captured bytes under the content-addressed canonical directory.
   * Staging + rename makes publication atomic; an existing verified bundle
   * for the digest is reused, never overwritten.
   */
  async publishBundle(captured: CapturedSource): Promise<{ bundleDigest: string; dir: string }> {
    const digest = captured.bundleDigest;
    const dir = this.canonicalDir(digest);
    if (existsSync(join(dir, "manifest.json"))) {
      this.#verifyCanonical(digest);
      return { bundleDigest: digest, dir };
    }
    mkdirSync(join(this.#dataDir, "workflow-bundles"), { recursive: true, mode: 0o700 });
    const staging = join(
      this.#dataDir,
      "workflow-bundles",
      `.staging-${digest.slice(0, 12)}-${randomBytes(6).toString("hex")}`,
    );
    try {
      mkdirSync(staging, { recursive: true, mode: 0o700 });
      for (const file of captured.files) {
        const dest = safeJoin(staging, file.entry.path);
        mkdirSync(dirname(dest), { recursive: true, mode: 0o755 });
        writeReadonlyFile(dest, file.bytes, file.entry.executable);
      }
      writeReadonlyFile(
        join(staging, "manifest.json"),
        Buffer.from(`${JSON.stringify(captured.manifest, null, 2)}\n`, "utf8"),
        false,
      );
      try {
        renameSync(staging, dir);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST" && existsSync(dir)) {
          throw error;
        }
        this.#verifyCanonical(digest);
      }
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
    return { bundleDigest: digest, dir };
  }

  /**
   * Unified preparation: capture → publish → normalize root + transitive
   * children from the staged bytes only. Manifest-source promptFile values
   * resolve from the staged bundle root; dependencies are keyed by bare id
   * for the engine freeze walker (which re-enforces cycles/depth/limits).
   */
  async prepareExecution(input: {
    sourceRoot: string;
    workflowId: string;
    bindingId: string;
    sourceId?: string | null;
    alias?: string | null;
    projectKind: "git" | "folder";
    /**
     * False captures and digests only (trigger staleness checks): the
     * canonical bundle is not published and no store row is written.
     */
    publish?: boolean;
  }): Promise<PreparedWorkflowExecution> {
    if (!/^[a-z0-9-]{1,64}$/u.test(input.workflowId)) {
      throw new DevChestraError("E_VALIDATION", "workflowId must be a bare workflow id.");
    }
    const captured = await this.captureSource(input.sourceRoot);
    if (input.publish !== false) await this.publishBundle(captured);
    const stagedTexts: Record<string, string> = Object.create(null);
    for (const file of captured.files) {
      stagedTexts[file.entry.path] = file.bytes.toString("utf8");
    }
    const loaded = new Map<string, PreparedWorkflowFile>();
    const loadOne = (bareId: string): PreparedWorkflowFile => {
      const existing = loaded.get(bareId);
      if (existing !== undefined) return existing;
      if (loaded.size >= 32) {
        throw new DevChestraError("E_WORKFLOW_INVALID", "Workflow bundle exceeds 32 definitions.");
      }
      const relPath = `${captured.layout.workflowsDir}/${bareId}.json`;
      const text = stagedTexts[relPath];
      if (text === undefined) {
        throw new DevChestraError(
          "E_NOT_FOUND",
          `Workflow '${bareId}' was not found in the frozen source bundle.`,
          { workflowId: bareId, workflowRelPath: relPath },
        );
      }
      const parsed = parseWorkflowJson(text);
      if (!parsed.ok) throw parsed.error;
      if (parsed.value.id !== bareId) {
        throw new DevChestraError("E_VALIDATION", "Workflow id must equal the file stem.", {
          field: "id",
          expected: bareId,
        });
      }
      const report = validateWorkflow(parsed.value, {
        projectKind: input.projectKind,
        ...(captured.layout.kind === "manifest" ? { allowSourcePromptPaths: true } : {}),
      });
      if (!report.ok) {
        const first = report.errors[0];
        throw new DevChestraError(
          "E_WORKFLOW_INVALID",
          `Workflow '${bareId}' is invalid: ${first?.message ?? "unknown error"}`,
          { issues: report.errors, warnings: report.warnings },
        );
      }
      const prompts = resolveStagedPrompts(parsed.value, captured.layout, stagedTexts);
      const normalized = normalizeWorkflow(parsed.value, {
        prompts,
        ...(captured.layout.kind === "manifest" ? { allowSourcePromptPaths: true } : {}),
      });
      if (!normalized.ok) throw normalized.error;
      const prepared: PreparedWorkflowFile = {
        id: bareId,
        normalized: normalized.value,
        hash: "", // filled below (hashWorkflow is async)
        text,
        workflowRelPath: relPath,
      };
      loaded.set(bareId, prepared);
      return prepared;
    };
    const root = loadOne(input.workflowId);
    root.hash = await hashWorkflow(root.normalized);
    const dependencies: Record<string, NormalizedWorkflow> = Object.create(null);
    const visiting = new Set<string>([root.id]);
    const heights = new Map<string, number>();
    const maxDepth = 8;
    const maxTotal = 32;
    const visitChild = async (ref: string): Promise<number> => {
      const bare = parseChildWorkflowRef(ref, input.alias ?? null);
      if (visiting.has(bare)) {
        throw new DevChestraError(
          "E_WORKFLOW_INVALID",
          `Workflow call cycle detected at '${bare}'`,
          {
            details: { chain: [...visiting, bare] },
          },
        );
      }
      const cachedHeight = heights.get(bare);
      if (cachedHeight !== undefined) return cachedHeight;
      if (!Object.hasOwn(dependencies, bare) && Object.keys(dependencies).length >= maxTotal) {
        throw new DevChestraError(
          "E_WORKFLOW_INVALID",
          `Workflow bundle exceeds ${maxTotal} definitions`,
        );
      }
      if (visiting.size > maxDepth) {
        throw new DevChestraError("E_WORKFLOW_INVALID", `Workflow call depth exceeds ${maxDepth}`);
      }
      visiting.add(bare);
      const child = loadOne(bare);
      child.hash = await hashWorkflow(child.normalized);
      dependencies[bare] = child.normalized;
      let height = 1;
      for (const node of workflowNodes(
        (child.normalized as unknown as { graph: WorkflowFile["graph"] }).graph,
      )) {
        if (node.type !== "workflow") continue;
        height = Math.max(height, 1 + (await visitChild(node.workflowId)));
      }
      visiting.delete(bare);
      if (height > maxDepth) {
        throw new DevChestraError("E_WORKFLOW_INVALID", `Workflow call depth exceeds ${maxDepth}`);
      }
      heights.set(bare, height);
      return height;
    };
    for (const node of workflowNodes(
      (root.normalized as unknown as { graph: WorkflowFile["graph"] }).graph,
    )) {
      if (node.type !== "workflow") continue;
      await visitChild(node.workflowId);
    }
    const executionRevision = executionRevisionFor({
      bundleDigest: captured.bundleDigest,
      rootWorkflowHash: root.hash,
      layoutVersion: BUNDLE_LAYOUT_VERSION,
    });
    if (input.publish !== false) {
      this.#store?.put({
        digest: captured.bundleDigest,
        executionRevision,
        manifest: captured.manifest,
      });
    }
    const bindingId = input.bindingId;
    const alias = input.alias ?? null;
    const resolver: PreparedWorkflowExecution["resolver"] = async (
      _projectId: string,
      workflowId: string,
      context?: WorkflowResolveContext,
    ) => {
      try {
        if (context?.sourceBindingId !== undefined && context.sourceBindingId !== bindingId) {
          return err(
            new CoreDevChestraError("E_NOT_FOUND", `Workflow '${workflowId}' was not found.`),
          );
        }
        const bare = parseChildWorkflowRef(workflowId, context?.alias ?? alias);
        const found = loaded.get(bare) ?? loadOne(bare);
        if (found.hash === "") found.hash = await hashWorkflow(found.normalized);
        return ok({ id: bare, normalized: found.normalized, hash: found.hash, text: found.text });
      } catch (error) {
        return err(toCoreError(error));
      }
    };
    return {
      layout: captured.layout,
      manifest: captured.manifest,
      bundleDigest: captured.bundleDigest,
      executionRevision,
      workflowHash: root.hash,
      root,
      dependencies,
      provenance: {
        sourceBindingId: bindingId,
        workflowId: input.workflowId,
        workflowSourceId: input.sourceId ?? null,
        sourceAlias: alias,
        bundleDigest: captured.bundleDigest,
        executionRevision,
        layoutVersion: BUNDLE_LAYOUT_VERSION,
        workflowRelativePath: root.workflowRelPath,
      },
      stagedTexts,
      resolver,
    };
  }

  /** Copy the retained canonical bundle into a private per-run directory. */
  materializeRunBundle(
    bundleDigest: string,
    runId: string,
  ): { workflowDir: string; runDataDir: string } {
    const manifest = this.#readCanonicalManifest(bundleDigest);
    const dest = this.runDir(runId);
    const dataDir = this.runDataDir(runId);
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    if (existsSync(dest)) {
      try {
        this.#verifyDirAgainstManifest(bundleDigest, manifest, dest);
        return { workflowDir: dest, runDataDir: dataDir };
      } catch {
        rmSync(dest, { recursive: true, force: true });
      }
    }
    const canonical = this.canonicalDir(bundleDigest);
    const staging = join(dirname(dest), `.materialize-${randomBytes(6).toString("hex")}`);
    try {
      mkdirSync(staging, { recursive: true, mode: 0o700 });
      for (const file of manifest.files) {
        const src = safeJoin(canonical, file.path);
        const target = safeJoin(staging, file.path);
        mkdirSync(dirname(target), { recursive: true, mode: 0o755 });
        copyFileSync(src, target);
        chmodReadonly(target, file.executable);
      }
      renameSync(staging, dest);
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
    this.#verifyDirAgainstManifest(bundleDigest, manifest, dest);
    return { workflowDir: dest, runDataDir: dataDir };
  }

  /** Integrity check used on resume/queued dispatch. Throws on corruption. */
  verifyRunBundle(bundleDigest: string, workflowDir: string): true {
    const manifest = this.#readCanonicalManifest(bundleDigest);
    this.#verifyDirAgainstManifest(bundleDigest, manifest, workflowDir);
    return true;
  }

  /** Engine-facing asset port (structural; wired by CLI composition). */
  assetPort(): WorkflowBundleAssetPort {
    return {
      materialize: async ({ bundleDigest, runId }) => {
        try {
          return ok(this.materializeRunBundle(bundleDigest, runId));
        } catch (error) {
          return err(toCoreError(error));
        }
      },
      verify: async ({ bundleDigest, workflowDir }) => {
        try {
          this.verifyRunBundle(bundleDigest, workflowDir);
          return ok(true as const);
        } catch (error) {
          return err(toCoreError(error));
        }
      },
    };
  }

  /**
   * Conservative GC: removes only canonical bundles absent from the store
   * reference set (run provenance ∪ explicit retentions). Without a store,
   * nothing is removed (fail-safe dry behavior).
   */
  async collectGarbage(
    options: { dryRun?: boolean } = {},
  ): Promise<{ removed: string[]; retained: string[] }> {
    if (this.#store === undefined) return { removed: [], retained: [] };
    const referenced = new Set(this.#store.referencedDigests());
    const removed: string[] = [];
    const retained: string[] = [];
    for (const record of this.#store.list()) {
      if (referenced.has(record.digest)) {
        retained.push(record.digest);
        continue;
      }
      if (options.dryRun === true) {
        removed.push(record.digest);
        continue;
      }
      rmSync(this.canonicalDir(record.digest), { recursive: true, force: true });
      this.#store.remove(record.digest);
      removed.push(record.digest);
    }
    return { removed, retained };
  }

  #readCanonicalManifest(bundleDigest: string): BundleManifest {
    const path = join(this.canonicalDir(bundleDigest), "manifest.json");
    let manifest: BundleManifest;
    let raw: Buffer;
    try {
      raw = readFileCapped(path, 4 * 1024 * 1024);
    } catch (error) {
      if (error instanceof DevChestraError && error.code === "E_NOT_FOUND") {
        throw new DevChestraError(
          "E_WORKFLOW_INVALID",
          "Frozen workflow bundle is missing; the run cannot be resumed from the live source.",
          { bundleDigest },
        );
      }
      if (error instanceof DevChestraError) throw error;
      throw corrupt(bundleDigest, "bundle manifest cannot be read");
    }
    try {
      manifest = JSON.parse(raw.toString("utf8")) as BundleManifest;
    } catch {
      throw corrupt(bundleDigest, "bundle manifest is not valid JSON");
    }
    const recomputed = createHash("sha256").update(stableStringify(manifest)).digest("hex");
    if (recomputed !== bundleDigest) {
      throw corrupt(bundleDigest, "bundle manifest digest mismatch");
    }
    return manifest;
  }

  #verifyCanonical(bundleDigest: string): void {
    const manifest = this.#readCanonicalManifest(bundleDigest);
    this.#verifyDirAgainstManifest(bundleDigest, manifest, this.canonicalDir(bundleDigest));
  }

  #verifyDirAgainstManifest(bundleDigest: string, manifest: BundleManifest, dir: string): void {
    const expected = new Map(manifest.files.map((file) => [file.path, file]));
    const seen = new Set<string>();
    const visit = (abs: string): void => {
      const rel = toPosix(relative(dir, abs));
      if (rel === "manifest.json" && abs === join(dir, "manifest.json")) return;
      let stat: ReturnType<typeof lstatSync>;
      try {
        stat = lstatSync(abs);
      } catch {
        throw corrupt(bundleDigest, `bundle entry '${rel}' is missing`);
      }
      if (stat.isSymbolicLink()) {
        throw corrupt(bundleDigest, `bundle entry '${rel}' is a symlink`);
      }
      if (stat.isDirectory()) {
        for (const item of readdirSync(abs, { withFileTypes: true })) visit(join(abs, item.name));
        return;
      }
      if (!stat.isFile())
        throw corrupt(bundleDigest, `bundle entry '${rel}' is not a regular file`);
      const entry = expected.get(rel);
      if (entry === undefined) throw corrupt(bundleDigest, `unexpected bundle file '${rel}'`);
      seen.add(rel);
      const bytes = readFileCapped(abs, this.#limits.maxFileBytes);
      if (bytes.length !== entry.bytes || sha256Hex(bytes) !== entry.sha256) {
        throw corrupt(bundleDigest, `bundle file '${rel}' failed its integrity check`);
      }
      if (
        process.platform !== "win32" &&
        (stat.mode & 0o777) !== (entry.executable ? 0o555 : 0o444)
      ) {
        throw corrupt(bundleDigest, `bundle file '${rel}' changed its executable mode`);
      }
    };
    if (!existsSync(dir)) {
      throw corrupt(bundleDigest, "bundle directory is missing");
    }
    visit(dir);
    for (const path of expected.keys()) {
      if (!seen.has(path)) throw corrupt(bundleDigest, `bundle file '${path}' is missing`);
    }
  }
}

function corrupt(bundleDigest: string, detail: string): DevChestraError {
  return new DevChestraError(
    "E_WORKFLOW_INVALID",
    `Frozen workflow bundle is corrupt: ${detail}.`,
    {
      bundleDigest,
    },
  );
}

function sameCapture(left: CapturedFile[], right: CapturedFile[]): boolean {
  if (left.length !== right.length) return false;
  return left.every((file, index) => {
    const other = right[index] as CapturedFile;
    return (
      file.entry.path === other.entry.path &&
      file.entry.sha256 === other.entry.sha256 &&
      file.entry.bytes === other.entry.bytes &&
      file.entry.mode === other.entry.mode
    );
  });
}

/**
 * Manifest-source prompt resolution from staged bytes. The promptFile value
 * keeps the schema-validated form (bare name or `<id>.prompts/<name>`); its
 * content is located under the bundle root, never the product project.
 */
function resolveStagedPrompts(
  file: WorkflowFile,
  layout: SourceLayout,
  stagedTexts: Readonly<Record<string, string>>,
): Record<string, string> {
  const prompts: Record<string, string> = {};
  for (const node of workflowNodes(file.graph)) {
    if (node.type !== "agent" || node.promptFile === undefined) continue;
    const base = basename(node.promptFile);
    const candidates = [
      node.promptFile,
      `${layout.workflowsDir}/${node.promptFile}`,
      `${file.id}.prompts/${node.promptFile}`,
      `${file.id}.prompts/${base}`,
      `${layout.workflowsDir}/${file.id}.prompts/${base}`,
      `prompts/${base}`,
    ];
    let content: string | undefined;
    for (const candidate of candidates) {
      const hit = stagedTexts[candidate];
      if (hit !== undefined) {
        content = hit;
        break;
      }
    }
    if (content === undefined) {
      throw new DevChestraError(
        "E_WORKFLOW_INVALID",
        `Prompt file '${node.promptFile}' was not found inside the frozen workflow bundle.`,
        { nodeId: node.id, candidates },
      );
    }
    if (Buffer.byteLength(content, "utf8") > 1024 * 1024) {
      throw new DevChestraError(
        "E_PAYLOAD_TOO_LARGE",
        `Prompt file '${node.promptFile}' exceeds the 1 MiB prompt limit.`,
        { nodeId: node.id },
      );
    }
    prompts[node.promptFile] = content;
    prompts[`${file.id}.prompts/${base}`] = content;
  }
  return prompts;
}

function readFileCapped(path: string, maxBytes: number): Buffer {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT")
      throw new DevChestraError("E_NOT_FOUND", `File not found: ${basename(path)}`);
    if (code === "ELOOP") throw forbidden("Bundle files must be regular files, not symlinks.");
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw forbidden("Bundle files must be regular files, not symlinks.");
    }
    if (stat.size > maxBytes) {
      throw new DevChestraError(
        "E_PAYLOAD_TOO_LARGE",
        `Bundle file exceeds the ${maxBytes}-byte limit.`,
      );
    }
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const chunk = Buffer.allocUnsafe(64 * 1024);
      const read = readSync(fd, chunk, 0, chunk.length, null);
      if (read === 0) break;
      total += read;
      if (total > maxBytes) {
        throw new DevChestraError(
          "E_PAYLOAD_TOO_LARGE",
          `Bundle file exceeds the ${maxBytes}-byte limit.`,
        );
      }
      chunks.push(chunk.subarray(0, read));
    }
    return Buffer.concat(chunks);
  } finally {
    closeSync(fd);
  }
}

function safeJoin(root: string, relPosix: string): string {
  const target = join(root, ...relPosix.split("/"));
  if (!isContained(root, target)) {
    throw forbidden(`Bundle path '${relPosix}' escapes its bundle directory.`);
  }
  return target;
}

function writeReadonlyFile(path: string, bytes: Buffer, executable: boolean): void {
  const fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
  try {
    let offset = 0;
    while (offset < bytes.length)
      offset += writeSync(fd, bytes, offset, bytes.length - offset, null);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  chmodReadonly(path, executable);
}

function chmodReadonly(path: string, executable: boolean): void {
  chmodSync(path, executable ? 0o555 : 0o444);
}

function toCoreError(error: unknown): CoreDevChestraError {
  if (error instanceof CoreDevChestraError) return error;
  const code = error instanceof DevChestraError ? error.code : null;
  const message = error instanceof Error ? error.message : String(error);
  switch (code) {
    case "E_NOT_FOUND":
      return new CoreDevChestraError("E_NOT_FOUND", message);
    case "E_FORBIDDEN_PATH":
      return new CoreDevChestraError("E_FORBIDDEN_PATH", message);
    case "E_PAYLOAD_TOO_LARGE":
      return new CoreDevChestraError("E_VALIDATION", message);
    case "E_CONFLICT":
      return new CoreDevChestraError("E_CONFLICT", message);
    case "E_VALIDATION":
      return new CoreDevChestraError("E_VALIDATION", message);
    case "E_WORKFLOW_INVALID":
      return new CoreDevChestraError("E_WORKFLOW_INVALID", message);
    default:
      return new CoreDevChestraError("E_INTERNAL", message);
  }
}

async function readGitMetadata(
  sourceRoot: string,
): Promise<{ head: string | null; dirty: boolean | null }> {
  let gitMarker: ReturnType<typeof lstatSync>;
  try {
    gitMarker = lstatSync(join(sourceRoot, ".git"));
  } catch {
    return { head: null, dirty: null };
  }
  // A symlinked .git could redirect git to arbitrary config; metadata is optional.
  if (gitMarker.isSymbolicLink()) return { head: null, dirty: null };
  try {
    const safe = [
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.hooksPath=" + "/dev/null",
      "-C",
      sourceRoot,
    ];
    const head = (
      await execFileAsync("git", [...safe, "rev-parse", "HEAD"], { timeout: 5000 })
    ).stdout.trim();
    const status = (
      await execFileAsync("git", [...safe, "status", "--porcelain"], { timeout: 5000 })
    ).stdout;
    return { head: head.length > 0 ? head : null, dirty: status.trim().length > 0 };
  } catch {
    return { head: null, dirty: null };
  }
}
