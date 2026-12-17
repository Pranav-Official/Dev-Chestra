import type {
  Clock,
  EventDraft,
  EventEnvelope,
  EventType,
  ExecutionIdentity,
  IdGen,
  JsonObject,
  NodeKind,
  Path,
  RecoveryDecision,
  RunId,
  RunStatus,
  RunView,
  RunWorkspaceBinding,
} from "@devchestra/core";
import type { SqliteDriver } from "./driver.js";

export interface OpenStoreOptions {
  /** Path to the database file. Tests use a real file under mkdtemp. */
  file: string;
  /** Defaults to better-sqlite3; pass nodeSqliteDriver for the local fallback. */
  driver?: SqliteDriver;
  clock?: Clock;
  idGen?: IdGen;
  /** Registered secret values (in memory only) rejected/redacted before any write. */
  secrets?: readonly string[];
}

export interface EnsureProjectInput {
  id: string;
  name: string;
  path: string;
  kind: "git" | "folder";
}

export interface ProjectRecord {
  id: string;
  name: string;
  path: string;
  kind: "git" | "folder";
  addedAt: number;
  nextRunNumber: number;
  missing: boolean;
}

/** Server has already validated the filesystem path; the store only updates metadata. */
export interface RelinkProjectInput {
  projectId: string;
  path: string;
  name?: string;
  kind?: "git" | "folder";
  missing?: boolean;
}

export interface WorkflowSourceRecord {
  id: string;
  kind: "local-checkout";
  name: string | null;
  /** Canonical (realpath) local root. Machine-specific; never exported as portable config. */
  canonicalRoot: string;
  createdAt: number;
  updatedAt: number;
  removedAt: number | null;
}

export interface ProjectWorkflowSourceBindingRecord {
  id: string;
  projectId: string;
  /** Null only for the built-in binding. */
  sourceId: string | null;
  kind: "builtin" | "local-checkout";
  /** Null only for the built-in binding. Unique per project among active bindings. */
  alias: string | null;
  enabled: boolean;
  editMode: "editable" | "read-only";
  /** Default destination for newly created workflows (presentation preference). */
  isDefault: boolean;
  layoutRevision: number;
  createdAt: number;
  updatedAt: number;
  detachedAt: number | null;
}

export interface RegisterWorkflowSourceInput {
  /** Server-validated canonical root. Re-registering a root revives its stable id. */
  canonicalRoot: string;
  name?: string | null;
  /** Explicit id (tests/composition); defaults to a minted `wfs_…` id. */
  id?: string;
}

export interface RelinkWorkflowSourceInput {
  sourceId: string;
  /** Server-validated canonical root. */
  canonicalRoot: string;
}

export interface AttachWorkflowSourceInput {
  projectId: string;
  sourceId: string;
  alias: string;
  editMode?: "editable" | "read-only";
  enabled?: boolean;
}

export interface UpdateWorkflowSourceBindingInput {
  projectId: string;
  bindingId: string;
  alias?: string;
  enabled?: boolean;
  editMode?: "editable" | "read-only";
  isDefault?: boolean;
}

/** Trusted caller-supplied launch metadata. The store never recomputes the fingerprint. */
export interface IdempotencyInput {
  /** Defaults to projectId. A different scope is rejected so keys cannot cross projects. */
  scope?: string;
  key: string;
  fingerprint: string;
}

export interface CreateRunInput {
  projectId: string;
  workflowId: string;
  workflowHash: string;
  /** Normalized workflow snapshot; serialized verbatim. */
  snapshot: unknown;
  /** Original workflow file text. */
  snapshotRaw: string;
  params?: JsonObject;
  budgets?: JsonObject;
  baseSha?: string;
  kind?: "run" | "node_test" | "poll_probe";
  /** Frozen run-level workspace choice. Omit only for legacy/manual runs. */
  workspace?: RunWorkspaceBinding;
  /** Optional durable idempotency claim, committed atomically with the run. */
  idempotency?: IdempotencyInput;
  /**
   * Immutable external-source provenance for this run. Omitted = built-in
   * legacy. When `sourceBindingId` is present it must name an existing
   * binding of this project.
   */
  source?: import("@devchestra/core").WorkflowRunSourceProvenance;
}

export interface CreateRunResult {
  runId: RunId;
  runNumber: number;
  /** True only when an unexpired idempotency key reused an existing run. */
  duplicate: boolean;
}

export interface EnsureExecutionInput {
  runId: RunId;
  path: Path;
  nodeId: string;
  kind?: NodeKind;
  /** Defaults to true for kind 'agent', false otherwise. */
  requireSubmission?: boolean;
  validationLimit?: number;
}

export interface BeginInvocationInput {
  runId: RunId;
  path: Path;
  attempt: number;
  pid?: number;
  lstart?: string;
  mode?: "fresh" | "resume";
  resolvedConfigHash?: string;
  /** Explicit user approval only; valid for an interrupted shell paused for uncertain side effects. */
  allowUncertainSideEffectRetry?: boolean;
  approvedBy?: string;
}

export interface SubmissionBase {
  identity: ExecutionIdentity;
  /** X-DevChestra-Call-Id. A transport retry MUST reuse it. */
  callId: string;
  /** Fingerprinted exactly (canonical JSON); never persisted itself. */
  request: unknown;
}

export interface ValidSubmission extends SubmissionBase {
  ok: true;
  output: unknown;
  schemaHash?: string;
}

export interface InvalidSubmission extends SubmissionBase {
  ok: false;
  /** Optional optimistic check; the store owns the durable next counter. */
  validationAttempt?: number;
  errors: readonly { path: string; message: string }[];
  errorCode?: string;
}

export type SubmitInput = ValidSubmission | InvalidSubmission;

export interface Receipt {
  runId: RunId;
  path: Path;
  attempt: number;
  generation: number;
  callId: string;
  requestFingerprint: string;
  ok: boolean;
  validationAttempt: number | null;
  validationAttemptsAfter: number;
  errorCode: string | null;
  errorMessage: string | null;
  outputId: string | null;
  eventId: number;
  createdAt: number;
}

export interface AcceptedOutput {
  id: string;
  runId: RunId;
  path: Path;
  attempt: number;
  generation: number;
  hash: string;
  bytes: number;
  json: unknown;
  createdAt: number;
}

export interface AcceptedSubmissionOutcome {
  kind: "accepted";
  /** True when the same callId+fingerprint was already committed. */
  duplicate: boolean;
  receipt: Receipt;
  output: AcceptedOutput;
  eventId: number;
}

export interface RejectedSubmissionOutcome {
  kind: "rejected";
  duplicate: boolean;
  receipt: Receipt;
  validationAttempt: number;
  validationAttemptsLeft: number;
  eventId: number;
}

export interface AlreadyAcceptedOutcome {
  kind: "already_accepted";
  output: AcceptedOutput;
  acceptedEventId: number;
}

export type SubmitOutcome =
  | AcceptedSubmissionOutcome
  | RejectedSubmissionOutcome
  | AlreadyAcceptedOutcome;

export interface ExecutionRow {
  runId: RunId;
  path: Path;
  nodeId: string;
  status: string;
  attempt: number;
  generation: number;
  kind: NodeKind | null;
  validationAttempts: number;
  validationLimit: number;
  crashAttempts: number;
  outputId: string | null;
  cli: string | null;
  sessionId: string | null;
  sessionCwd: string | null;
  model: string | null;
  startedAt: number | null;
  endedAt: number | null;
  workspaceDir: string | null;
  branch: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  lastEventId: number;
}

export interface ProcessRecord {
  identity: ExecutionIdentity;
  pid: number | null;
  pidStart: string | null;
  binary: string | null;
  cwd: string | null;
  startedAt: number;
  stoppedAt: number | null;
  stopReason: string | null;
  exitCode: number | null;
}

export interface ActiveProcess extends ProcessRecord {
  status: string;
}

export interface RecordSpawnedInput {
  identity: ExecutionIdentity;
  pid: number;
  pidStart: string;
  binary: string;
  cwd: string;
}

export interface RecordDeterministicOutputInput {
  identity: ExecutionIdentity;
  output: unknown;
}

export interface RecordDeterministicOutputResult {
  output: AcceptedOutput;
  eventId: number;
  duplicate: boolean;
}

export interface GateEvaluationInput {
  branch: string;
  matched: boolean;
  error?: string;
}

export interface RecordGateDecisionInput {
  identity: ExecutionIdentity;
  /** Null records an evaluation failure; the gate succeeds only for a branch. */
  branch: string | null;
  evaluated: readonly GateEvaluationInput[];
}

export interface RecordDecisionInput {
  identity: ExecutionIdentity;
  provider: string;
  model: string;
  questionIds?: readonly string[];
  /** Normalized model answer (contract section 4). */
  output: unknown;
  routing: { branch: string | null; reason: string };
  usage?: { inputTokens: number; outputTokens: number };
}

export interface RecordJoinResolutionInput {
  identity: ExecutionIdentity;
  mode: "first" | "all";
  /** Declared input names that received an active edge. */
  active: readonly string[];
  /** Declared input names whose inbound edge was dead. */
  skipped: readonly string[];
  /** Already resolved by the caller: first=active input output, all={input:output|null}. */
  output: unknown;
}

export interface RoutingCommitResult {
  /** Null for a failed gate decision, which never writes a success output. */
  output: AcceptedOutput | null;
  decisionEventId: number | null;
  completionEventId: number | null;
  duplicate: boolean;
}

export interface ContextCaptureRecord {
  id: string;
  runId: RunId;
  path: Path;
  attempt: number;
  generation: number;
  bytes: number;
  manifest: import("@devchestra/core").ExecutionContextManifest;
  createdAt: number;
}

export interface CreateContextCaptureInput {
  runId: RunId;
  path: Path;
  identity: ExecutionIdentity;
  entries: import("@devchestra/core").CaptureEntry[];
}

export interface StartLoopInput {
  identity: ExecutionIdentity;
  /** Legacy inline parent scope; each value <=16 KiB JSON. Mutually exclusive with parentRef. */
  parent?: JsonObject;
  /** Reference-backed parent capture; the manifest lives in context_captures. */
  parentRef?: import("@devchestra/core").ExecutionContextRef;
  /** Initial carried state for iteration 1; <=16 KiB JSON, secret-free. */
  state: JsonObject;
}

export interface StartLoopResult {
  loop: import("@devchestra/core").LoopView;
  eventId: number | null;
  duplicate: boolean;
}

export interface DecideLoopInput {
  identity: ExecutionIdentity;
  /** 1-based round; must equal the controller's current iteration for new decisions. */
  iteration: number;
  /** Validated body result; <=16 KiB JSON, secret-free. Absence of nextState retains state. */
  result: unknown;
  /** True only when the stop condition matched; false continues unless outcome is terminal. */
  done: boolean;
  /** Carried state for the next round; omit to retain current state. Forbidden on terminal rounds. */
  nextState?: JsonObject;
  /**
   * Terminal outcome. `condition_met` needs done=true; `iteration_limit` needs
   * done=false (budget exhausted, routed downstream). Omit for continuing rounds;
   * done=true without an outcome is recorded as `condition_met`.
   */
  outcome?: import("@devchestra/core").LoopOutcome;
}

export interface DecideLoopResult {
  loop: import("@devchestra/core").LoopView;
  eventId: number | null;
  duplicate: boolean;
}

export interface RunRecord {
  archivedAt?: number | null;
  id: RunId;
  project: { id: string; name: string; path: string; kind: "git" | "folder" };
  workflowId: string;
  /** External-source provenance snapshot; nulls on legacy built-in runs. */
  sourceBindingId?: string | null;
  workflowSourceId?: string | null;
  workflowRelativePath?: string | null;
  sourceAlias?: string | null;
  sourceBundleDigest?: string | null;
  sourceSnapshotId?: string | null;
  runNumber: number;
  kind: "run" | "node_test" | "poll_probe";
  status: string;
  workflowHash: string;
  snapshot: unknown;
  snapshotRaw: string;
  params: JsonObject;
  budgets: JsonObject;
  baseSha: string | null;
  /** Null only for runs created before run-level workspaces existed. */
  workspace: RunWorkspaceBinding | null;
  createdAt: number;
  startedAt: number | null;
  endedAt: number | null;
  pauseReason: string | null;
  costUsd: number;
  tokens: number;
  activeMs: number;
  pausedMs: number;
  supervisorUsd: number;
  result: unknown;
}

/** Lightweight run row for list endpoints; never includes the frozen snapshot. */
export interface RunSummary {
  archivedAt?: number | null;
  workflowName?: string | null;
  id: RunId;
  projectId: string;
  projectName: string;
  projectPath: string;
  projectKind: "git" | "folder";
  workflowId: string;
  /** External-source provenance; nulls on legacy built-in runs. */
  sourceBindingId?: string | null;
  workflowSourceId?: string | null;
  workflowRelativePath?: string | null;
  sourceAlias?: string | null;
  sourceBundleDigest?: string | null;
  sourceSnapshotId?: string | null;
  workflowHash: string;
  runNumber: number;
  kind: "run" | "node_test" | "poll_probe";
  status: RunStatus;
  createdAt: number;
  startedAt: number | null;
  endedAt: number | null;
  pauseReason: string | null;
  costUsd: number;
  tokens: number;
  activeMs: number;
  pausedMs: number;
}

export interface RunListFilters {
  archived?: boolean;
  projectId?: string;
  workflowId?: string;
  /**
   * Restrict to one source binding. `"builtin"`/null-equivalent matches
   * legacy NULL rows plus the project's built-in binding; omit for all.
   */
  sourceBindingId?: string | null;
  /** One status or a list; empty means no status filter. */
  status?: RunStatus | readonly RunStatus[];
  cursor?: string;
  limit?: number;
  /** Probe runs are hidden unless this is true. */
  includeProbeRuns?: boolean;
}

export interface RunListPage {
  items: RunSummary[];
  nextCursor: string | null;
}

export interface RunSnapshot {
  runId: RunId;
  run: RunRecord;
  view: RunView;
  /** Max events.id included in `view`; captured in the same read transaction. */
  watermark: number;
}

/** Aggregated cost/token usage.
 *
 * `total` rolls up the runs table (authoritative run-level cost/tokens).
 * `byProvider` breaks executions down by CLI provider then model.
 */
export interface UsageModelSummary {
  model: string;
  usd: number;
  tokens: number;
}

export interface UsageProviderSummary {
  provider: string;
  usd: number;
  tokens: number;
  byModel: UsageModelSummary[];
}

export interface UsageProjectSummary {
  projectId: string;
  name: string;
  /** True for a project the user removed; its runs still count toward every total. */
  removed: boolean;
  usd: number;
  tokens: number;
  byProvider: UsageProviderSummary[];
}

export interface UsageSummary {
  total: { usd: number; tokens: number };
  byProvider: UsageProviderSummary[];
  /** Spend per project, highest first, with each project's own provider split. */
  byProject: UsageProjectSummary[];
}

export interface UsageFilter {
  projectId?: string;
  /** Probe runs are hidden unless this is true. */
  includeProbeRuns?: boolean;
}

export interface EventPageOptions {
  /** Numeric replay position. Mutually exclusive with `cursor`. */
  after?: number;
  cursor?: string;
  /** Inclusive upper bound; pins a backlog to a snapshot watermark. */
  upTo?: number;
  limit?: number;
  types?: readonly EventType[];
  /** Literal prefix. `%` and `_` are not wildcards. */
  pathPrefix?: string;
}

export interface EventPage {
  items: EventEnvelope[];
  nextCursor: string | null;
  /** Last returned event id (numeric equivalent for `?after=` clients). */
  nextAfter: number | null;
  /** Current max event id for the run, even when `upTo` is lower. */
  watermark: number;
}

export type OutputKind = "output" | "input" | "map_result" | "loop_carry";

export interface OutputRecord {
  id: string;
  runId: RunId;
  path: Path;
  attempt: number;
  generation: number;
  kind: OutputKind;
  hash: string;
  bytes: number;
  json: unknown;
  createdAt: number;
}

export interface OutputProvenanceQuery {
  runId: RunId;
  path?: Path;
  attempt?: number;
  generation?: number;
  kind?: OutputKind | readonly OutputKind[];
  cursor?: string;
  limit?: number;
}

export interface OutputMetadata {
  id: string;
  runId: RunId;
  path: Path;
  attempt: number;
  generation: number;
  kind: OutputKind;
  hash: string;
  bytes: number;
  createdAt: number;
}

export interface OutputMetadataPage {
  items: OutputMetadata[];
  nextCursor: string | null;
}

export interface OutputProvenancePage {
  items: OutputRecord[];
  nextCursor: string | null;
}

export interface ProcessHistory {
  pid: number | null;
  pidStart: string | null;
  binary: string | null;
  cwd: string | null;
  startedAt: number | null;
  stoppedAt: number | null;
  stopReason: string | null;
  exitCode: number | null;
  spawnedEventId: number | null;
  stoppedEventId: number | null;
}

export interface ExecutionAttemptHistory {
  attempt: number;
  generation: number;
  mode: "fresh" | "resume" | null;
  startedAt: number | null;
  stoppedAt: number | null;
  stopReason: string | null;
  exitCode: number | null;
  cli: string | null;
  model: string | null;
  sessionId: string | null;
  /** Highest validation attempt seen for this logical attempt (0 = none). */
  validationAttempts: number;
  process: ProcessHistory | null;
}

export interface TranscriptHistory {
  attempt: number;
  generation: number;
  file: string;
  bytes: number;
  eventId: number;
  ts: number;
}

export interface ExecutionHistory {
  runId: RunId;
  path: Path;
  attempts: ExecutionAttemptHistory[];
  /** Newest first. */
  transcripts: TranscriptHistory[];
  latestTranscript: TranscriptHistory | null;
}

export interface RecordProcessStoppedInput {
  identity: ExecutionIdentity;
  reason: "exited" | "killed" | "grace_timeout" | "crash";
  exitCode?: number | null;
}

export interface RecordWorkspaceFinalizedInput {
  identity: ExecutionIdentity;
  dir: string;
  commitSha?: string;
}

export interface CompleteExecutionInput {
  identity: ExecutionIdentity;
}

export interface CompleteExecutionResult {
  status: "succeeded";
  eventId: number;
}

export interface CompleteAcceptedAfterRecoveryInput {
  identity: ExecutionIdentity;
  /** Evidence established at boot: the process no longer exists. */
  processStop: {
    reason: "exited" | "killed" | "grace_timeout" | "crash";
    exitCode?: number | null;
  };
  /** Evidence from an actually completed workspace finalization. */
  workspace: { dir: string; commitSha?: string };
}

export interface RequestApprovalInput {
  identity: ExecutionIdentity;
  message: string;
  irreversible?: boolean;
  criteria?: string[];
}
export interface RequestApprovalResult {
  duplicate: boolean;
  requestId: string;
  requestEventId: number | null;
  waitingEventId: number | null;
}
export interface ResolveApprovalInput {
  identity: ExecutionIdentity;
  requestId: string;
  decision: "approve" | "reject";
  by: string;
  note?: string;
}
export interface ResolveApprovalResult {
  duplicate: boolean;
  resolvedEventId: number | null;
  completionEventId: number | null;
  runCompletedEventId: number | null;
  output: { id: string; hash: string } | null;
}
export interface ApprovalRecord {
  runId: RunId;
  path: Path;
  attempt: number;
  generation: number;
  requestId: string;
  message: string;
  irreversible: boolean;
  criteria: string[] | null;
  requestedEventId: number;
  decision: "approve" | "reject" | null;
  by: string | null;
  note: string | null;
  resolvedEventId: number | null;
  status: string;
}
export interface ApprovalWake {
  runId: RunId;
  path: Path;
  attempt: number;
  generation: number;
  requestId: string;
  decision: "approve" | "reject";
}
export type { ListEventsOptions } from "./projection.js";

export interface RecoveredExecution {
  runId: RunId;
  path: Path;
  from: string;
  to: string;
  decision:
    | RecoveryDecision["action"]
    | "await_accepted_finalization"
    | "pause_uncertain_side_effect";
  applied: boolean;
  pauseReason?: string;
}

export interface RecoveryReport {
  runId: RunId;
  /** Projection was rebuilt from the full event log before decisions. */
  rebuilt: boolean;
  executions: RecoveredExecution[];
}

export type {
  Clock,
  EventDraft,
  EventEnvelope,
  EventType,
  ExecutionIdentity,
  IdGen,
  JsonObject,
  Path,
  RunId,
  RunView,
};
