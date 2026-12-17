import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { buildChildEnv, type CliId } from "@devchestra/adapters";
import {
  type Clock,
  DevChestraError,
  type EventDraft,
  type ExecutionIdentity,
  hashJson,
  isRecord,
  isRunWorkspaceBinding,
  type Path,
  parsePath,
  type Result,
  type RunId,
  type RunStatus,
  systemClock,
} from "@devchestra/core";
import {
  compileExpression,
  type ExpressionExecutor,
  evaluate,
  type NormalizedNode,
  type RenderedTemplate,
  renderTemplate,
} from "@devchestra/schema";
import { createNodeExpressionExecutor } from "@devchestra/schema/node";
import type { AcceptedOutput, ExecutionRow, RunRecord, Store } from "@devchestra/store";
import type { ScratchWorkspace } from "@devchestra/workspaces";
import { ExecutionContextCache } from "./execution-context.js";
import type { PlanNode, ScopeSource } from "./graph-plan.js";
import { stripUi } from "./hash-config.js";
import { decisionScopeValue } from "./scope.js";

export { decisionScopeValue } from "./scope.js";

import type { EngineDeps } from "./types.js";

export interface ActiveRunState {
  readonly abort: AbortController;
  reason: "user" | "shutdown" | null;
  readonly tokens: Set<() => void>;
  overrideApprovedBy?: string;
}

/**
 * Resolve a node's workspace mode from the frozen run snapshot. Recovery and
 * accepted-output finalization use this too, so a missing or malformed
 * workspace fails closed instead of silently falling back to scratch.
 */
function workspaceModeFor(run: RunRecord, path: string): "scratch" | "worktree" {
  const snapshot = run.snapshot;
  const graph = isRecord(snapshot) ? snapshot.graph : undefined;
  let nodes: unknown = isRecord(graph) ? graph.nodes : undefined;
  let node: unknown;
  const parsed = parsePath(path);
  if (!parsed.ok) throw parsed.error;
  for (const segment of parsed.value) {
    node = Array.isArray(nodes)
      ? nodes.find((candidate) => isRecord(candidate) && candidate.id === segment.node)
      : undefined;
    nodes = isRecord(node) && isRecord(node.body) ? node.body.nodes : undefined;
  }
  const workspace = isRecord(node) ? node.workspace : undefined;
  if (!isRecord(workspace)) {
    throw new DevChestraError(
      "E_WORKFLOW_INVALID",
      `Run snapshot has no workspace for node '${path}'; refusing to default to scratch`,
      { details: { runId: run.id, path } },
    );
  }
  if (workspace.mode === "scratch" || workspace.mode === "worktree") return workspace.mode;
  throw new DevChestraError(
    "E_WORKFLOW_INVALID",
    `Run snapshot node '${path}' has unsupported workspace mode '${String(workspace.mode)}'`,
    { details: { runId: run.id, path, mode: workspace.mode } },
  );
}

export function toDevChestraError(
  error: unknown,
  code: "E_INTERNAL" | "E_WORKSPACE" = "E_INTERNAL",
): DevChestraError {
  if (error instanceof DevChestraError) return error;
  return new DevChestraError(code, error instanceof Error ? error.message : String(error), {
    cause: error,
  });
}

export function serializeError(error: DevChestraError): {
  code: DevChestraError["code"];
  message: string;
  details?: unknown;
} {
  return {
    code: error.code,
    message: error.message,
    ...(error.details === undefined ? {} : { details: error.details }),
  };
}

export class EngineContext {
  readonly deps: EngineDeps;
  readonly store: Store;
  readonly clock: Clock;
  readonly #executor = createNodeExpressionExecutor();
  /** Immutable capture scopes resolved once per engine (per run lifetime). */
  readonly contextCache = new ExecutionContextCache();
  /** Materialized frozen bundles per run, verified once per drive start. */
  readonly #assets = new Map<
    string,
    { bundleDigest: string; workflowDir: string; runDataDir: string }
  >();

  constructor(deps: EngineDeps) {
    this.deps = deps;
    this.store = deps.store;
    this.clock = deps.clock ?? systemClock;
  }

  now(): number {
    return this.clock.now();
  }

  expressionExecutor(): ExpressionExecutor {
    return this.#executor;
  }

  run(runId: string): RunRecord {
    const record = this.store.runs.get(runId as RunId);
    if (record === null) throw new DevChestraError("E_NOT_FOUND", `Run ${runId} does not exist`);
    return record;
  }

  execution(runId: string, path: string): ExecutionRow {
    const row = this.store.executions.get(runId as RunId, path as Path);
    if (row === null)
      throw new DevChestraError("E_NOT_FOUND", `Execution ${runId}/${path} is missing`);
    return row;
  }

  output(runId: string, path: string, attempt: number): AcceptedOutput | null {
    return this.store.outputs.get({ runId: runId as RunId, path: path as Path, attempt });
  }

  configHash(node: PlanNode): Promise<string> {
    return hashJson(stripUi(node.raw));
  }

  workflowHash(snapshot: unknown): Promise<string> {
    return hashJson(snapshot);
  }

  async evaluate(source: string, scope: Readonly<Record<string, unknown>>): Promise<unknown> {
    const compiled = compileExpression(source);
    if (!compiled.ok) throw compiled.error;
    const result = await evaluate(compiled.value, scope, { executor: this.#executor });
    if (!result.ok) throw result.error;
    return result.value;
  }

  async render(
    template: string,
    scope: Readonly<Record<string, unknown>>,
    shell = false,
  ): Promise<RenderedTemplate> {
    const result = await renderTemplate(template, scope, {
      executor: this.#executor,
      shell,
      shellStyle: process.platform === "win32" ? "powershell" : "posix",
      ...(shell ? { timeoutMs: 2_000 } : {}),
    });
    if (!result.ok) throw result.error;
    return result.value;
  }

  /**
   * Scope data is true ancestors only. In a routing plan a skipped or never-run
   * ancestor resolves to null; a succeeded ancestor with no output is corrupt.
   */
  async chainOutputs(
    run: RunRecord,
    source: ScopeSource,
    nodeId: string,
  ): Promise<Array<{ nodeId: string; output: unknown }>> {
    const outputs: Array<{ nodeId: string; output: unknown }> = [];
    // Body Start has no parameters, even when its node id is not "start".
    if (source.body) outputs.push({ nodeId: "start", output: {} });
    for (const [nodeId, output] of Object.entries(source.scope ?? {})) {
      outputs.push({ nodeId, output });
    }
    for (const id of source.ancestorsOf(nodeId)) {
      const localId = source.byId.get(id)?.raw.id;
      outputs.push({
        nodeId: source.body ? String(localId) : id,
        output: this.ancestorValue(run, id),
      });
    }
    return outputs;
  }

  ancestorValue(run: RunRecord, nodeId: string): unknown {
    const execution = this.store.executions.get(run.id, nodeId as Path);
    if (execution === null) {
      throw new DevChestraError("E_INTERNAL", `Ancestor '${nodeId}' has no execution row`, {
        details: { runId: run.id },
      });
    }
    if (execution.status === "skipped") return null;
    if (execution.status === "succeeded") {
      const output = this.output(run.id, nodeId, execution.attempt);
      if (output === null) {
        throw new DevChestraError(
          "E_INTERNAL",
          `Ancestor '${nodeId}' has no output for attempt ${execution.attempt}`,
          { details: { runId: run.id } },
        );
      }
      return execution.kind === "decision" ? decisionScopeValue(output.json) : output.json;
    }
    if (
      execution.status === "failed" ||
      execution.status === "rejected" ||
      execution.status === "cancelled"
    ) {
      return null;
    }
    throw new DevChestraError(
      "E_INTERNAL",
      `Ancestor '${nodeId}' is ${execution.status}; a ready node cannot use an unresolved ancestor`,
      { details: { runId: run.id, status: execution.status } },
    );
  }

  baseEnv(cli: CliId, runtimeEnv?: Readonly<Record<string, string>>): Record<string, string> {
    const env = buildChildEnv(cli, {
      base: this.deps.env ?? process.env,
      extraNames: this.deps.extraEnvNames ?? [],
    });
    // Runtime-owned paths are merged after allowlist filtering so shell,
    // agent and gateway processes observe identical values.
    if (runtimeEnv !== undefined) Object.assign(env, runtimeEnv);
    return env;
  }

  /** Frozen bundle dirs materialized for one run, when it carries provenance. */
  workflowDirs(run: RunRecord): { workflowDir: string; runDataDir: string } | null {
    const cached = this.#assets.get(run.id as string);
    if (cached !== undefined && cached.bundleDigest === (run.sourceBundleDigest ?? "")) {
      return { workflowDir: cached.workflowDir, runDataDir: cached.runDataDir };
    }
    return null;
  }

  private runDataDir(run: RunRecord): string {
    return join(this.deps.dataDir, "runs", run.id as string, "data");
  }

  /**
   * DEVCHESTRA_* runtime paths for one node execution. WORKSPACE_DIR is the
   * node's selected product workspace; WORKFLOW_DIR exists only for frozen
   * external runs (legacy built-ins keep their workflow environment untouched);
   * RUN_DATA_DIR is the run-owned scratch directory for every run.
   */
  runtimeEnv(run: RunRecord, workspaceDir?: string): Record<string, string> {
    const env: Record<string, string> = {};
    if (workspaceDir !== undefined) env.DEVCHESTRA_WORKSPACE_DIR = workspaceDir;
    env.DEVCHESTRA_RUN_DATA_DIR = this.workflowDirs(run)?.runDataDir ?? this.runDataDir(run);
    const dirs = this.workflowDirs(run);
    if (dirs !== null) env.DEVCHESTRA_WORKFLOW_DIR = dirs.workflowDir;
    return env;
  }

  /** Materialize + verify the run's frozen bundle before any node executes. */
  async prepareAssets(run: RunRecord): Promise<void> {
    const runDataDir = this.runDataDir(run);
    mkdirSync(runDataDir, { recursive: true, mode: 0o700 });
    const digest = run.sourceBundleDigest;
    if (digest === null || digest === undefined || digest === "") return;
    const port = this.deps.workflowAssets;
    if (port === undefined) {
      throw new DevChestraError(
        "E_WORKFLOW_INVALID",
        `Run ${run.id} carries a frozen workflow bundle but no workflow asset port is configured; refusing to execute from a live source`,
        { details: { runId: run.id, bundleDigest: digest } },
      );
    }
    const result = await port.materialize({
      bundleDigest: digest,
      runId: run.id as string,
      dataDir: this.deps.dataDir,
    });
    if (!result.ok) throw result.error;
    if (port.verify !== undefined) {
      const verified = await port.verify({
        bundleDigest: digest,
        workflowDir: result.value.workflowDir,
      });
      if (!verified.ok) throw verified.error;
    }
    this.#assets.set(run.id as string, {
      bundleDigest: digest,
      workflowDir: result.value.workflowDir,
      runDataDir: result.value.runDataDir,
    });
  }

  /**
   * Recheck the materialized bundle before every node dispatch. A changed or
   * corrupt bundle fails the run explicitly instead of executing changed assets.
   */
  async verifyAssets(run: RunRecord): Promise<void> {
    const digest = run.sourceBundleDigest;
    if (digest === null || digest === undefined || digest === "") return;
    const port = this.deps.workflowAssets;
    if (port === undefined) {
      throw new DevChestraError(
        "E_WORKFLOW_INVALID",
        `Run ${run.id} carries a frozen workflow bundle but no workflow asset port is configured; refusing to execute from a live source`,
        { details: { runId: run.id, bundleDigest: digest } },
      );
    }
    let cached = this.#assets.get(run.id as string);
    if (cached === undefined || cached.bundleDigest !== digest) {
      await this.prepareAssets(run);
      cached = this.#assets.get(run.id as string);
    }
    if (cached === undefined || port.verify === undefined) return;
    const verified = await port.verify({
      bundleDigest: digest,
      workflowDir: cached.workflowDir,
    });
    if (!verified.ok) throw verified.error;
  }

  async prepareRun(run: RunRecord, requireExisting: boolean, signal: AbortSignal): Promise<void> {
    const binding = run.workspace;
    if (binding === null) {
      await this.prepareAssets(run);
      return;
    }
    if (!isRunWorkspaceBinding(binding)) {
      throw new DevChestraError(
        "E_WORKFLOW_INVALID",
        `Run ${run.id} has a malformed workspace binding; refusing to execute`,
        { details: { runId: run.id } },
      );
    }
    const prepare = this.deps.workspaces.prepare;
    if (prepare === undefined) {
      throw new DevChestraError(
        "E_WORKSPACE",
        "Workspace port cannot prepare run-level workspaces; refusing to run",
        { details: { runId: run.id, step: "prepare_unsupported" } },
      );
    }
    const result = await prepare({
      dataDir: this.deps.dataDir,
      projectId: run.project.id,
      runId: run.id,
      projectRoot: binding.projectRoot,
      selection: binding.selection,
      ...(requireExisting ? { requireExisting: true } : {}),
      signal,
    });
    if (!result.ok) throw result.error;
    await this.prepareAssets(run);
  }

  async acquire(
    run: RunRecord,
    path: string,
    attempt: number,
    generation: number,
    signal: AbortSignal,
    requireExisting = false,
  ): Promise<ScratchWorkspace> {
    const binding = run.workspace;
    if (binding !== null && !isRunWorkspaceBinding(binding)) {
      throw new DevChestraError(
        "E_WORKFLOW_INVALID",
        `Run ${run.id} has a malformed workspace binding; refusing to execute`,
        { details: { runId: run.id } },
      );
    }
    if (binding !== null && this.deps.workspaces.prepare === undefined) {
      throw new DevChestraError(
        "E_WORKSPACE",
        "Workspace port cannot prepare run-level workspaces; refusing to acquire",
        { details: { runId: run.id, step: "prepare_unsupported" } },
      );
    }
    // Once the run binding is prepared, acquisition is reuse-only: a missing
    // binding must never be silently rebuilt during a resume.
    const reuseOnly = requireExisting || binding !== null;
    const result = await this.deps.workspaces.acquire({
      dataDir: this.deps.dataDir,
      projectId: run.project.id,
      runId: run.id,
      path,
      attempt,
      generation,
      ...(binding === null ? { mode: workspaceModeFor(run, path) } : { runWorkspace: binding }),
      ...(reuseOnly ? { requireExisting: true } : {}),
      projectRoot: binding === null ? run.project.path : binding.projectRoot,
      signal,
    });
    if (!result.ok) throw result.error;
    return result.value;
  }

  appendWorkspaceCreated(identity: ExecutionIdentity, workspace: ScratchWorkspace): void {
    const baseSha = (workspace as { baseSha?: unknown }).baseSha;
    this.append(identity.runId, identity.path, "workspace.created", "engine", {
      attempt: identity.attempt,
      generation: identity.generation,
      mode: workspace.mode,
      dir: workspace.dir,
      ...(typeof baseSha === "string" ? { baseSha } : {}),
    });
  }

  async finalize(
    workspace: ScratchWorkspace,
    identity: ExecutionIdentity,
    outcome: "success" | "failed" | "cancelled",
    stop: {
      reason: "exited" | "killed" | "grace_timeout" | "crash";
      exitCode?: number | null;
    },
  ): Promise<{ dir: string; commitSha?: string }> {
    const result = await this.deps.workspaces.finalize(workspace, {
      outcome,
      process: {
        attempt: identity.attempt,
        generation: identity.generation,
        stopped: true,
        reason: stop.reason,
        ...(stop.exitCode === undefined ? {} : { exitCode: stop.exitCode }),
      },
    });
    if (!result.ok) throw result.error;
    this.store.executions.recordWorkspaceFinalized({
      identity,
      dir: result.value.dir,
    });
    return { dir: result.value.dir };
  }

  release(workspace: ScratchWorkspace): void {
    this.deps.workspaces.release(workspace);
  }

  recordStop(
    identity: ExecutionIdentity,
    reason: "exited" | "killed" | "grace_timeout" | "crash",
    exitCode?: number | null,
  ): void {
    this.store.executions.recordProcessStopped({
      identity,
      reason,
      ...(exitCode === undefined ? {} : { exitCode }),
    });
  }

  persistedStop(
    identity: ExecutionIdentity,
  ): { reason: "exited" | "killed" | "grace_timeout" | "crash"; exitCode: number | null } | null {
    const stopped = this.store.view.get(identity.runId).executions[identity.path]?.processStopped;
    if (stopped === null || stopped === undefined) return null;
    return { reason: stopped.reason, exitCode: stopped.exitCode };
  }

  append(
    runId: string,
    path: string,
    type: string,
    actor: "engine" | "user" | "scheduler" | "system",
    payload: unknown,
  ): void {
    this.store.events.append(runId as RunId, [
      {
        runId: runId as RunId,
        path: path as Path,
        type,
        actor,
        payload,
      } as EventDraft,
    ]);
  }

  currentStatus(identity: ExecutionIdentity): string {
    return this.execution(identity.runId, identity.path).status;
  }

  transition(
    identity: ExecutionIdentity,
    to: "succeeded" | "failed" | "cancelled" | "interrupted",
    reason?: string,
  ): void {
    const from = this.currentStatus(identity);
    this.append(identity.runId, identity.path, "node.state", "engine", {
      from,
      to,
      attempt: identity.attempt,
      generation: identity.generation,
      ...(reason === undefined ? {} : { reason }),
    });
  }

  failExecution(
    run: RunRecord,
    node: PlanNode,
    identity: ExecutionIdentity,
    error: DevChestraError,
  ): void {
    this.appendError(run.id, node.id, error);
    try {
      this.transition(identity, "failed", error.message);
    } catch {
      // A terminal transition may already have happened; the run still fails below.
    }
  }

  appendError(runId: string, path: string, error: DevChestraError): void {
    this.append(runId, path, "error.logged", "engine", serializeError(error));
  }

  appendSession(
    identity: ExecutionIdentity,
    cli: string,
    sessionId: string,
    cwd: string,
    model?: string,
  ): void {
    this.append(identity.runId, identity.path, "node.session.captured", "engine", {
      attempt: identity.attempt,
      generation: identity.generation,
      cli,
      sessionId,
      cwd,
      ...(model === undefined ? {} : { model }),
    });
  }

  appendUsage(
    identity: ExecutionIdentity,
    usage: { tokensIn?: number; tokensOut?: number; costUsd?: number },
    costSource: "reported" | "estimated" | "none",
  ): void {
    this.append(identity.runId, identity.path, "node.usage", "engine", {
      attempt: identity.attempt,
      generation: identity.generation,
      ...(usage.tokensIn === undefined ? {} : { tokensIn: usage.tokensIn }),
      ...(usage.tokensOut === undefined ? {} : { tokensOut: usage.tokensOut }),
      ...(usage.costUsd === undefined ? {} : { costUsd: usage.costUsd }),
      costSource,
    });
  }

  appendInputResolved(
    identity: ExecutionIdentity,
    inputsHash: string,
    inputs: Record<string, unknown>,
  ): void {
    const size = Buffer.byteLength(JSON.stringify(inputs), "utf8");
    this.append(identity.runId, identity.path, "node.input.resolved", "engine", {
      attempt: identity.attempt,
      generation: identity.generation,
      inputsHash,
      inputs: size <= 48 * 1024 ? inputs : { truncated: true, bytes: size },
    });
  }

  appendTranscriptRef(identity: ExecutionIdentity, file: string, bytes: number): void {
    this.append(identity.runId, identity.path, "node.transcript.ref", "engine", {
      attempt: identity.attempt,
      generation: identity.generation,
      file,
      bytes,
    });
  }

  /** Release cached capture scopes for a run. Called on terminal transitions;
   * paused/resumable runs keep theirs so resume resolves the same outputs. */
  releaseRunContext(runId: string): void {
    this.contextCache.evictRun(runId);
    this.#assets.delete(runId);
  }

  completeRun(
    runId: string,
    status: "success" | "failed" | "rejected",
    endPath: string,
    result?: unknown,
    error?: DevChestraError,
  ): void {
    this.append(runId, endPath, "run.completed", "engine", {
      status,
      endPath,
      ...(result === undefined ? {} : { result }),
      ...(error === undefined ? {} : { error: serializeError(error) }),
    });
    this.releaseRunContext(runId);
  }

  failRun(runId: string, error: DevChestraError): void {
    try {
      const run = this.run(runId);
      if (isTerminal(run.status as RunStatus)) {
        this.releaseRunContext(runId);
        return;
      }
    } catch {
      return;
    }
    try {
      this.store.events.append(runId as RunId, [
        {
          runId: runId as RunId,
          path: "" as Path,
          type: "error.logged",
          actor: "engine",
          payload: serializeError(error),
        } as EventDraft,
        {
          runId: runId as RunId,
          path: "" as Path,
          type: "run.completed",
          actor: "engine",
          payload: { status: "failed", error: serializeError(error) },
        } as EventDraft,
      ]);
    } catch {
      // The run may already be terminal from a racing cancel.
    }
    this.releaseRunContext(runId);
  }

  outcome(runId: string): import("./types.js").RunOutcome {
    const run = this.run(runId);
    const view = this.store.view.get(run.id);
    const lastError = view.errors.at(-1);
    return {
      runId: run.id,
      status: run.status as RunStatus,
      ...(run.result === null || run.result === undefined ? {} : { result: run.result }),
      ...(view.pauseReason === null ? {} : { pausedReason: view.pauseReason }),
      ...(lastError === undefined
        ? {}
        : { error: { code: lastError.code, message: lastError.message } }),
    };
  }
}

export function isTerminal(status: RunStatus): boolean {
  return (
    status === "succeeded" || status === "failed" || status === "rejected" || status === "cancelled"
  );
}

export function unwrap<T>(result: Result<T, DevChestraError>): T {
  if (!result.ok) throw result.error;
  return result.value;
}

export type { NormalizedNode };
