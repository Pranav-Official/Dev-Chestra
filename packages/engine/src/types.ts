import type { AdapterRegistry, CliId, ResolvedMcpServer, RunRequest } from "@devchestra/adapters";
import type {
  Clock,
  DevChestraError,
  EventEnvelope,
  ExecutionIdentity,
  JsonObject,
  Result,
  RunStatus,
  RunView,
  RunWorkspaceSelection,
  SerializedError,
} from "@devchestra/core";
import type { DecisionService } from "@devchestra/decisions";
import type {
  EffectiveModelTiers,
  McpScope,
  McpSelection,
  NormalizedWorkflow,
  PollProbe,
  ProdCliId,
  ShellPolicy,
} from "@devchestra/schema";
import type { Store } from "@devchestra/store";
import type {
  AcquireScratchRequest,
  FinalizeScratchInfo,
  FinalizeScratchRequest,
  PrepareRunWorkspaceRequest,
  RunWorkspaceIdentity,
  ScratchWorkspace,
} from "@devchestra/workspaces";

export type EngineCli = ProdCliId | "fake";

/** One transcript-facing event from a gateway `exec` call. The text is already redacted by the engine. */
export interface GatewayToolEvent {
  readonly kind: "tool" | "tool_result";
  readonly text: string;
}

/**
 * Server-owned shell policy for one run. Carried by the exec token only, never
 * taken from tool arguments. `cwd` is the real workspace; `env` is the
 * allowlisted child env (no provider credentials).
 */
export interface GatewayShellScope {
  readonly policy: ShellPolicy;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly onToolEvent?: (event: GatewayToolEvent) => void;
}

export interface GatewayScope {
  readonly identity: ExecutionIdentity;
  readonly outputSchema: Record<string, unknown>;
  readonly outputSchemaHash: string;
  readonly validationLimit: number;
  readonly expiresAt: number;
  /** Present only for agents with a shell policy; enables the `exec` tool. */
  readonly shell?: GatewayShellScope;
}

export interface IssuedToken {
  readonly token: string;
  revoke(): void;
  drain?(): Promise<void>;
}

export interface GatewayPort {
  readonly url: string;
  issue(scope: GatewayScope): IssuedToken;
}

/**
 * Names-only view of an MCP server the CLI knows, for switching unselected
 * servers off. Mirrors the discovery contract (`@devchestra/adapters`
 * `McpResolver`); method syntax keeps the real implementation assignable to
 * this structural slot.
 */
export interface KnownMcpServer {
  readonly name: string;
  readonly scope: McpScope;
  readonly connectorId?: string;
}

/**
 * Structural resolver the engine calls right before an agent launch. The real
 * implementation is built by the discovery worker and exported from
 * `@devchestra/adapters`; tests use an in-test fake. `list` never fails the node,
 * `resolve` fails it fast (never silent skip).
 */
export interface McpResolver {
  /** Everything the CLI knows for this project. Names only (no secrets). */
  list(cli: string, projectDir: string): Promise<{ servers: KnownMcpServer[]; warnings: string[] }>;
  /** Selected servers with launch details. Fails (never skips) when one is missing. */
  resolve(
    cli: string,
    projectDir: string,
    selection: readonly McpSelection[],
  ): Promise<
    Result<
      { extra: ResolvedMcpServer[]; known: NonNullable<RunRequest["knownMcp"]> },
      DevChestraError
    >
  >;
}

export interface WorkspacePort {
  /** Run-level preflight. Optional for legacy/test ports. */
  prepare?(
    request: PrepareRunWorkspaceRequest,
  ): Promise<Result<RunWorkspaceIdentity, DevChestraError>>;
  acquire(request: AcquireScratchRequest): Promise<Result<ScratchWorkspace, DevChestraError>>;
  finalize(
    workspace: ScratchWorkspace,
    request: FinalizeScratchRequest,
  ): Promise<Result<FinalizeScratchInfo, DevChestraError>>;
  release(workspace: ScratchWorkspace): void;
}

export interface OutputValidationIssue {
  readonly path: string;
  readonly message: string;
}

export type OutputValidation =
  | { readonly ok: true }
  | { readonly ok: false; readonly issues: readonly OutputValidationIssue[] };

/**
 * Single workflow definition resolved by workflowId within one project.
 * `normalized` is the frozen NormalizedWorkflow snapshot (typed as unknown
 * here so the engine never depends on schema-package validation timing).
 */
export interface ResolvedChildWorkflow {
  readonly id: string;
  readonly normalized: unknown;
  readonly hash: string;
  readonly text: string;
}

/**
 * Project-bound single-id reader. The server/CLI injects the safe loader
 * (parse+validate+normalize); the engine owns the transitive freeze walker.
 * Same-project is enforced by the caller passing the parent projectId.
 */
export interface WorkflowResolver {
  resolve(
    projectId: string,
    workflowId: string,
    context?: WorkflowResolveContext,
  ): Promise<Result<ResolvedChildWorkflow, DevChestraError>>;
}

/** Source context carried through the freeze walker. Bare ids are built-in. */
export interface WorkflowResolveContext {
  readonly sourceBindingId?: string;
  readonly bundleDigest?: string;
  readonly alias?: string | null;
}

/**
 * Frozen external-workflow provenance supplied at launch. Persisted on the
 * run (execution revision rides in the store snapshotId column) and inherited
 * by same-source children. `bundleDigest` + `executionRevision` are required
 * for external launches; script-only edits change the revision.
 */
export interface RunSourceProvenanceInput {
  readonly sourceBindingId: string;
  readonly workflowId: string;
  readonly workflowSourceId?: string | null;
  readonly sourceAlias?: string | null;
  readonly bundleDigest: string;
  readonly executionRevision: string;
  readonly layoutVersion?: number;
  readonly workflowRelativePath?: string | null;
}

/**
 * Materializes a retained canonical bundle into a private per-run copy and
 * verifies its integrity. Implemented by the server bundle service; the
 * engine never reads a live source checkout.
 */
export interface WorkflowAssetPort {
  materialize(request: {
    bundleDigest: string;
    runId: string;
    dataDir: string;
  }): Promise<Result<{ workflowDir: string; runDataDir: string }, DevChestraError>>;
  verify?(request: {
    bundleDigest: string;
    workflowDir: string;
  }): Promise<Result<true, DevChestraError>>;
}

/**
 * Source of the project's effective model-tier mapping (committed settings merged with
 * the machine-local file). The engine reads it once when a run is launched, so a settings
 * edit made mid-run never changes a run that already started.
 */
export interface ModelTierSource {
  load(projectId: string): Promise<Result<EffectiveModelTiers, DevChestraError>>;
}

export interface EngineDeps {
  readonly store: Store;
  readonly adapters: AdapterRegistry;
  readonly workspaces: WorkspacePort;
  readonly gateway: GatewayPort;
  readonly dataDir: string;
  readonly nodeBin: string;
  readonly mcpShimEntry: string;
  readonly clock?: Clock;
  readonly finishGraceMs?: number;
  readonly shutdownGraceMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  /** Caller-owned opt-in for unverified real CLI profiles. Fake is test-only behind DEVCHESTRA_ALLOW_FAKE. */
  readonly allowExperimentalClis?: readonly ProdCliId[];
  /** Provider on/off switch from Settings. Absent means every CLI is enabled. */
  readonly isCliEnabled?: (cli: CliId) => boolean;
  readonly prompts?: Readonly<Record<string, string>>;
  /** Explicit non-secret env names the caller wants preserved (e.g. fake fixture path). */
  readonly extraEnvNames?: readonly string[];
  /** Caller-owned tightening for tests/ops; never raises the workflow timeout. */
  readonly maxNodeTimeoutMs?: number;
  /** Required for loops and joins that declare output schemas. */
  readonly validateOutput?: (schema: Record<string, unknown>, value: unknown) => OutputValidation;
  /**
   * Decision-model service for `decision` nodes. Composition roots pass a
   * real `createDecisionService()`; when it is missing a decision node fails
   * with an actionable `E_PROVIDER` error instead of hanging or defaulting.
   */
  readonly decisions?: DecisionService;
  /**
   * MCP resolver for agent `mcpServers` selections. The coordinator wires the
   * real implementation; when a selection exists but no resolver is
   * configured, the node fails with an actionable error.
   */
  readonly mcpResolver?: McpResolver;
  /** Project-bound child workflow reader; required when a plan contains workflow/foreach bodies. */
  readonly workflowResolver?: WorkflowResolver;
  /** Frozen-bundle materializer for external-source runs; required when a launch carries provenance. */
  readonly workflowAssets?: WorkflowAssetPort;
  /** Model-tier mapping for agent nodes that name a tier. Without it such a workflow cannot launch. */
  readonly modelTiers?: ModelTierSource;
}

export interface RunIdempotency {
  /** Caller-owned namespace; defaults to projectId in the store. */
  readonly scope: string;
  readonly key: string;
  /** Canonical fingerprint of the normalized snapshot + params. */
  readonly fingerprint: string;
}

export interface StartRunInput {
  readonly projectId: string;
  readonly workflowId: string;
  readonly snapshot: NormalizedWorkflow | unknown;
  readonly snapshotRaw: string;
  readonly params?: JsonObject;
  readonly budgets?: JsonObject;
  readonly baseSha?: string;
  /** Run kind. Probes use 'poll_probe' so listings can hide them. Defaults to 'run'. */
  readonly kind?: "run" | "poll_probe";
  /** One workspace per run; defaults to the registered project root. */
  readonly workspace?: RunWorkspaceSelection;
  readonly idempotency?: RunIdempotency;
  /** Frozen transitive child workflow snapshots (id -> NormalizedWorkflow). Composed by server/CLI or the engine freeze walker. */
  readonly workflowDependencies?: Readonly<Record<string, unknown>>;
  /** Explicit stable source selector. Must match sourceProvenance.bindingId when both are set. */
  readonly sourceBindingId?: string;
  /** Frozen external-source provenance; requires a configured workflowAssets port. */
  readonly sourceProvenance?: RunSourceProvenanceInput;
  /** Set for webhook deliveries: claimed and armed-checked in the run's transaction. */
  readonly delivery?: WebhookDeliveryClaim;
}

/** Identifies one webhook delivery and the armed revision the caller froze it against. */
export interface WebhookDeliveryClaim {
  readonly hookId: string;
  /** Absent when the provider sent no delivery ID: no deduplication, but the armed check still runs. */
  readonly deliveryId?: string;
  readonly fingerprint: string;
  readonly armedRevision: string;
}

export interface RunOutcome {
  readonly runId: string;
  readonly status: RunStatus;
  readonly result?: unknown;
  readonly pausedReason?: string;
  readonly error?: SerializedError;
}

/** Raw probe output: shell stdout plus exit code, or the agent's structured output. */
export type ProbeRawOutput =
  | { readonly kind: "shell"; readonly stdout: string; readonly exitCode: number }
  | { readonly kind: "agent"; readonly output: unknown };

export interface ProbePollInput {
  readonly projectId: string;
  readonly workflowId: string;
  /** Armed snapshot the tick probes; its start node carries the params under test. */
  readonly snapshot: NormalizedWorkflow;
  /** The start.polling probe. Read from the snapshot by the caller. */
  readonly probe: PollProbe;
  /**
   * Where the probe runs. `project` is the registered project root with no
   * checkout and no worktree; `worktree` is a fresh worktree per tick.
   */
  readonly workspace: "project" | "worktree";
  /** Probe deadline in milliseconds. The caller keeps it below the interval. */
  readonly timeoutMs: number;
  /** Probe node timeout in minutes. Defaults to 1, the tightest engine step. */
  readonly timeoutMin?: number;
  /** Armed external-source provenance: probes run from the armed bundle, never the live checkout. */
  readonly sourceBindingId?: string;
  readonly sourceProvenance?: RunSourceProvenanceInput;
}

export interface ProbePollResult {
  readonly runId: string;
  readonly raw: ProbeRawOutput;
  readonly durationMs: number;
}

/**
 * Returned as soon as the run is durable, before any node completes. A
 * duplicate id is the original run: completion is the active run's promise
 * when this engine owns it, otherwise the current (non-dispatched) outcome.
 */
export interface LaunchResult {
  readonly runId: string;
  readonly duplicate: boolean;
  readonly completion: Promise<RunOutcome>;
}

export interface ResumeOptions {
  readonly allowUncertainSideEffectRetry?: boolean;
  readonly approvedBy?: string;
  readonly uncertaintyFence?: {
    path: string;
    attempt: number;
    generation: number;
    eventId: number;
  };
}

export interface Engine {
  start(): Promise<void>;
  /**
   * Abort active drives and wait for them to settle, at most `graceMs`
   * (else `shutdownGraceMs`, else 30s). Returns after the deadline even if
   * a drive is still settling; late outcomes resolve in the background.
   */
  stop(options?: { graceMs?: number }): Promise<void>;
  /**
   * Durable enqueue; resolves before the run starts. A queued run starts when a
   * concurrency slot is free, and the completion settles when it finishes.
   */
  launch(input: StartRunInput): Promise<Result<LaunchResult, DevChestraError>>;
  /** Starts queued runs that fit under the current limit (call after it changes). */
  pumpQueue(): void;
  /** Durable resume + async dispatch; resolves before the run completes. */
  launchResume(
    runId: string,
    options?: ResumeOptions,
  ): Promise<Result<LaunchResult, DevChestraError>>;
  /** Compatibility: awaits launch(...).completion. */
  run(input: StartRunInput): Promise<Result<RunOutcome, DevChestraError>>;
  /** Compatibility: awaits launchResume(...).completion. */
  resume(runId: string, options?: ResumeOptions): Promise<Result<RunOutcome, DevChestraError>>;
  /**
   * Runs one polling probe as an ordinary run of kind 'poll_probe' and waits
   * for it. Returns the probe's raw output, or a failure when the probe run
   * fails, times out, or the provider is disabled.
   */
  probe(input: ProbePollInput): Promise<Result<ProbePollResult, DevChestraError>>;
  cancel(runId: string): Promise<Result<void, DevChestraError>>;
  subscribe(callback: (event: EventEnvelope) => void): () => void;
  view(runId: string): RunView;
  getRun(runId: string): Promise<RunOutcome | null>;
}
