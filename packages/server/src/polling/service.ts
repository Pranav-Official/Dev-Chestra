import { randomBytes } from "node:crypto";
import {
  type ArmedPollTriggerItem,
  POLL_INTERVAL_LIMITS as LIMITS,
  type PollIssue,
  type PollProbeResult,
  type PollProbeType,
  type PollTriggerState,
  type PollTriggerStatus,
  type RunWorkspaceSelection,
} from "@devchestra/api";
import { isRecord } from "@devchestra/core";
import {
  type NormalizedStartNode,
  type NormalizedWorkflow,
  normalizeWorkflow,
  type PollProbeOutput,
  pollProbeTimeoutMin,
  resolvePollResult,
  type WorkflowFile,
  workflowNodes,
} from "@devchestra/schema";
import type { PollTriggerRecord } from "@devchestra/store";
import type { BrowserWorkspacePort, ProjectView } from "../browser/ports.js";
import { assertProjectPathAllowed } from "../browser/workflow.js";
import { validateRunWorkspace } from "../browser/workspaces.js";
import { DevChestraError, devchestraErrorCode } from "../errors.js";
import { hashJson } from "../hash.js";
import type { WorkflowDocumentView, WorkflowProject } from "../workflows/service.js";
import type {
  BrowserPollPorts,
  PollSourceProvenance,
  PollSourceResolution,
  PollSourceResolverPort,
} from "./ports.js";

const NEW_WORKTREE: RunWorkspaceSelection = { mode: "new-worktree" };
const REFRESH_MESSAGE_MAX = 500;
const VALIDATION_CODE = "E_VALIDATION";
/** Upper bound for an on-demand probe-now run. Armed ticks are bound by their interval. */
const PROBE_NOW_TIMEOUT_MS = 5 * 60 * 1000;

/** `pol_` plus 16 random bytes in base64url. Poller IDs are routing keys, not credentials. */
export function newPollerId(): string {
  return `pol_${randomBytes(16).toString("base64url")}`;
}

/** Per-operation source selector: omitted/null/"builtin" selects the built-in source. */
export interface PollOperationOptions {
  readonly sourceBindingId?: string | null;
}

/**
 * The managed-workflow surface the polling service uses. Structurally the
 * managed service (which gained the trailing source options); kept narrow so
 * tests can fake documents and locks without the file service.
 */
export interface PollWorkflowAccess {
  get(
    project: WorkflowProject,
    id: string,
    opts?: { readonly sourceBindingId?: string | null },
  ): WorkflowDocumentView;
  exclusive<T>(
    project: WorkflowProject,
    run: () => Promise<T>,
    opts?: { readonly sourceBindingId?: string | null },
  ): Promise<T>;
}

export interface PollServiceDeps {
  readonly ports: BrowserPollPorts;
  readonly workflows: PollWorkflowAccess;
  readonly dataDir: string;
  readonly getProject: (projectId: string) => ProjectView | null | Promise<ProjectView | null>;
  /**
   * Registry resolver for source identity. Absent means built-in only:
   * external selectors are refused instead of guessing a source.
   */
  readonly sources?: PollSourceResolverPort | undefined;
  readonly workspaceService?: BrowserWorkspacePort | undefined;
  readonly log?: ((line: string) => void) | undefined;
}

type SavedRead =
  | { readonly kind: "missing" }
  | {
      readonly kind: "unreadable";
      readonly error: unknown;
      readonly code: string;
      readonly issues: PollIssue[];
    }
  | { readonly kind: "document"; readonly document: WorkflowDocumentView };

interface FrozenRevision {
  readonly snapshot: NormalizedWorkflow;
  readonly snapshotRaw: string;
  readonly bundle: Record<string, unknown>;
  readonly revision: string;
  /** External frozen bundle metadata; all null for built-in arms. */
  readonly bundleDigest: string | null;
  readonly executionRevision: string | null;
  readonly provenance: PollSourceProvenance | null;
}

interface ResolvedBinding {
  readonly resolution: PollSourceResolution;
  /** Stored trigger key: null for built-in, the stable binding id otherwise. */
  readonly storedBindingId: string | null;
  readonly external: boolean;
  /** Raw caller selector, passed through to the managed-workflow access. */
  readonly selector: string | null;
}

/**
 * Polling trigger lifecycle for saved workflows, plus the on-demand probe.
 * The timer lives in the scheduler; every state change goes through the
 * store's transactional methods. Modelled on the webhook service: the freeze,
 * revision and saved-file helpers below are minimal copies kept local so the
 * webhook path stays untouched.
 */
export class PollService {
  readonly #deps: PollServiceDeps;

  constructor(deps: PollServiceDeps) {
    this.#deps = deps;
  }

  get #store(): BrowserPollPorts["store"] {
    return this.#deps.ports.store;
  }

  async status(
    project: WorkflowProject,
    workflowId: string,
    opts?: PollOperationOptions,
  ): Promise<PollTriggerStatus> {
    const resolved = this.#resolveBinding(project, opts?.sourceBindingId);
    const trigger = this.#store.pollTriggers.trigger(
      project.id,
      workflowId,
      resolved.storedBindingId,
    );
    const saved = this.#readSaved(project, workflowId, resolved);
    if (saved.kind === "missing" && trigger === null) {
      throw new DevChestraError("E_NOT_FOUND", `Workflow '${workflowId}' not found.`);
    }
    const supported = saved.kind === "document" && declaresPolling(saved.document.workflow);
    const base = this.#statusBase(trigger, supported, resolved.storedBindingId);
    if (trigger === null || !trigger.armed) {
      return { ...base, armed: false, state: "off", issues: [] };
    }
    const invalid = (issues: PollIssue[]): PollTriggerStatus => ({
      ...base,
      armed: true,
      state: "invalid",
      issues,
    });
    if (saved.kind === "missing") {
      return invalid([{ code: "E_NOT_FOUND", message: "The saved workflow was not found." }]);
    }
    if (saved.kind === "unreadable") return invalid(saved.issues);
    const { document } = saved;
    if (!document.validation.ok) return invalid(issuesOf(document.validation.errors));
    if (!supported) {
      return invalid([
        {
          code: "E_POLL_NOT_ENABLED",
          message: "The saved workflow no longer enables polling triggers.",
        },
      ]);
    }
    let state: PollTriggerState;
    try {
      const frozen = await this.#frozen(project, workflowId, document, resolved, false);
      if (frozen.revision !== trigger.armedRevision) state = "stale";
      else if (trigger.lastOutcome === "failed") state = "failing";
      else state = "current";
    } catch (error) {
      const code = devchestraErrorCode(error);
      if (code === null) throw error;
      return invalid([{ code, message: messageOf(error) }]);
    }
    return { ...base, armed: true, state, issues: [] };
  }

  /** Lists all currently armed pollers across registered projects with live status. */
  async listArmed(projects: readonly ProjectView[]): Promise<ArmedPollTriggerItem[]> {
    const byProject = new Map(projects.map((p) => [p.id, p] as const));
    const armed = this.#store.pollTriggers.listArmed();
    const items: ArmedPollTriggerItem[] = [];
    for (const poller of armed) {
      const project = byProject.get(poller.projectId);
      if (project === undefined) continue;
      const wp: WorkflowProject = {
        id: project.id,
        path: project.path,
        kind: project.kind,
        missing: project.missing,
      };
      let status: PollTriggerStatus;
      try {
        status = await this.status(wp, poller.workflowId, {
          sourceBindingId: poller.sourceBindingId,
        });
      } catch {
        status = {
          ...this.#statusBase(poller, false),
          armed: true,
          state: "invalid",
          issues: [],
        };
      }
      if (!status.armed) continue;
      const start = startOfSnapshot(poller.snapshot);
      const probeType: PollProbeType | null =
        start?.polling?.probe?.type === "shell" || start?.polling?.probe?.type === "agent"
          ? start.polling.probe.type
          : null;
      const workflowName = snapshotName(poller.snapshot) ?? poller.workflowId;
      items.push({
        kind: "polling",
        projectId: project.id,
        projectName: project.name,
        sourceBindingId: poller.sourceBindingId,
        workflowId: poller.workflowId,
        workflowName,
        armedRevision: status.armedRevision,
        bundleDigest: status.bundleDigest ?? null,
        executionRevision: status.executionRevision ?? null,
        probeType,
        state: status.state,
        intervalSeconds: status.intervalSeconds,
        armedAt: status.armedAt,
        nextDueAt: status.nextDueAt,
        lastTickAt: status.lastTickAt,
        lastOutcome: status.lastOutcome,
        lastRunId: status.lastRunId,
        consecutiveFailures: status.consecutiveFailures,
        lastError: status.lastError,
        refreshError: status.refreshError,
      });
    }
    return items;
  }

  /**
   * Arms the saved workflow with an interval. Arming again with a new interval
   * updates it; the poller row is created on the first arm only.
   */
  async arm(
    project: WorkflowProject,
    workflowId: string,
    intervalSeconds: number,
    opts?: PollOperationOptions,
  ): Promise<PollTriggerStatus> {
    const resolved = this.#resolveBinding(project, opts?.sourceBindingId);
    return this.#deps.workflows.exclusive(
      project,
      async () => {
        const document = this.#requireDocument(project, workflowId, resolved);
        const polling = pollingOf(document.workflow);
        if (polling === null) throw notSupported();
        checkInterval(polling.probe.type, intervalSeconds);
        await this.#requireNewWorktree(this.#projectRoot(project));
        if (resolved.external && !resolved.resolution.enabled) throw sourceDisabled();
        const frozen = await this.#frozen(project, workflowId, document, resolved, true);
        const existing = this.#store.pollTriggers.trigger(
          project.id,
          workflowId,
          resolved.storedBindingId,
        );
        let pollerId: string;
        if (existing === null) {
          pollerId = newPollerId();
          this.#store.pollTriggers.create({
            pollerId,
            projectId: project.id,
            workflowId,
            sourceBindingId: resolved.storedBindingId,
          });
        } else {
          pollerId = existing.pollerId;
        }
        const previousDigest =
          existing === null
            ? null
            : (this.#store.pollTriggers.runtimeFor(pollerId)?.bundleDigest ?? null);
        this.#retainForArm(frozen, pollerId);
        try {
          this.#store.pollTriggers.arm(pollerId, {
            armedRevision: frozen.revision,
            snapshot: frozen.snapshot,
            snapshotRaw: frozen.snapshotRaw,
            bundle: frozen.bundle,
            intervalSeconds,
            bundleDigest: frozen.bundleDigest,
            executionRevision: frozen.executionRevision,
            provenance: frozen.provenance === null ? null : { ...frozen.provenance },
          });
        } catch (error) {
          this.#releaseQuietly(frozen.bundleDigest, pollerId);
          throw error;
        }
        if (previousDigest !== null && previousDigest !== frozen.bundleDigest) {
          this.#releaseQuietly(previousDigest, pollerId);
        }
        return this.status(project, workflowId, opts);
      },
      resolved.selector === null ? undefined : { sourceBindingId: resolved.selector },
    );
  }

  /** Disarms the trigger. Idempotent: a workflow with no trigger reports `off`. */
  async disarm(
    project: WorkflowProject,
    workflowId: string,
    opts?: PollOperationOptions,
  ): Promise<PollTriggerStatus> {
    const resolved = this.#resolveBinding(project, opts?.sourceBindingId);
    const trigger = this.#store.pollTriggers.trigger(
      project.id,
      workflowId,
      resolved.storedBindingId,
    );
    if (trigger?.armed === true) this.#store.pollTriggers.disarm(trigger.pollerId);
    return this.status(project, workflowId, opts);
  }

  /**
   * Re-freezes an armed trigger from the saved files (for external sources:
   * the full bundle, so script-only edits land here and only here). Keeps the
   * old revision on failure.
   */
  async refresh(
    project: WorkflowProject,
    workflowId: string,
    opts?: PollOperationOptions,
  ): Promise<PollTriggerStatus> {
    const resolved = this.#resolveBinding(project, opts?.sourceBindingId);
    await this.#deps.workflows.exclusive(
      project,
      () => this.#refreshArmed(project, workflowId, resolved),
      resolved.selector === null ? undefined : { sourceBindingId: resolved.selector },
    );
    return this.status(project, workflowId, opts);
  }

  /** Disarms every poller of one binding. Detach wiring calls this. */
  disarmForBinding(projectId: string, sourceBindingId?: string | null): void {
    this.#store.pollTriggers.disarmForBinding(projectId, sourceBindingId);
  }

  /**
   * Runs one probe against the SAVED workflow, armed or not. It never starts a
   * workflow run and never writes a dedupe claim, and it counts toward neither
   * the failure streak nor `lastTickAt`.
   */
  async probeNow(
    project: WorkflowProject,
    workflowId: string,
    opts?: PollOperationOptions,
  ): Promise<PollProbeResult> {
    const began = Date.now();
    const finish = (result: Omit<PollProbeResult, "durationMs">): PollProbeResult => ({
      ...result,
      durationMs: Date.now() - began,
    });
    const sel = this.#resolveBinding(project, opts?.sourceBindingId);
    const document = this.#requireDocument(project, workflowId, sel);
    const polling = pollingOf(document.workflow);
    if (polling === null) throw notSupported();
    // External probes run the staged bundle snapshot (prompts/assets frozen),
    // never a live-checkout normalization. Built-in keeps the saved-file path.
    let snapshot: NormalizedWorkflow;
    let provenance: PollSourceProvenance | null = null;
    if (sel.external) {
      if (!sel.resolution.enabled) throw sourceDisabled();
      // An on-demand probe against the saved workflow stages and publishes its
      // own immutable bundle; the probe run materializes that digest, never
      // the live checkout. Armed scheduler ticks use the armed row's digest.
      const frozen = await this.#frozen(project, workflowId, document, sel, true);
      snapshot = frozen.snapshot;
      provenance = frozen.provenance;
    } else {
      const normalized = normalizeWorkflow(document.workflow);
      if (!normalized.ok) {
        throw invalidWorkflow([
          {
            code: devchestraErrorCode(normalized.error) ?? VALIDATION_CODE,
            message: normalized.error.message,
          },
        ]);
      }
      snapshot = normalized.value;
    }
    const start = startOfSnapshot(snapshot);
    if (start === null || start.polling === undefined) throw notSupported();
    const probe = start.polling.probe;
    const timeoutMs = Math.min(pollProbeTimeoutMin(probe) * 60_000, PROBE_NOW_TIMEOUT_MS);
    let raw: PollProbeOutput;
    try {
      const outcome = await this.#deps.ports.runs.probe({
        projectId: project.id,
        workflowId,
        snapshot,
        ...(provenance === null
          ? {}
          : {
              sourceBindingId: provenance.sourceBindingId,
              sourceProvenance: provenance,
            }),
        probe,
        workspace: start.polling.workspace ?? "project",
        timeoutMs,
        timeoutMin: Math.max(1, Math.min(480, Math.floor(timeoutMs / 60_000))),
      });
      raw = outcome.raw;
    } catch (error) {
      return finish({
        outcome: "failed",
        params: null,
        dedupeKey: null,
        wouldSkipAsDuplicate: false,
        error: messageOf(error),
      });
    }
    const resolved = resolvePollResult(start, raw);
    if (!resolved.ok) {
      return finish({
        outcome: "failed",
        params: null,
        dedupeKey: null,
        wouldSkipAsDuplicate: false,
        error: resolved.error.message,
      });
    }
    if (!resolved.value.found) {
      return finish({
        outcome: "nothing",
        params: null,
        dedupeKey: null,
        wouldSkipAsDuplicate: false,
        error: null,
      });
    }
    const key = resolved.value.dedupeKey ?? hashJson(resolved.value.params);
    return finish({
      outcome: "found",
      params: resolved.value.params as PollProbeResult["params"],
      dedupeKey: key,
      wouldSkipAsDuplicate: this.#wouldSkip(
        project.id,
        workflowId,
        start,
        key,
        sel.storedBindingId,
      ),
      error: null,
    });
  }

  /**
   * Best-effort refresh after a successful save of the root workflow. A failure is
   * recorded on the trigger and never reaches the save response.
   */
  async afterSave(
    project: WorkflowProject,
    workflowId: string,
    sourceBindingId?: string | null,
  ): Promise<void> {
    try {
      const resolved = this.#resolveBinding(project, sourceBindingId);
      await this.#deps.workflows.exclusive(
        project,
        async () => {
          const trigger = this.#store.pollTriggers.trigger(
            project.id,
            workflowId,
            resolved.storedBindingId,
          );
          if (trigger?.armed !== true) return;
          await this.#refreshArmed(project, workflowId, resolved);
        },
        resolved.selector === null ? undefined : { sourceBindingId: resolved.selector },
      );
    } catch {
      this.#log(`polling refresh after save did not complete for workflow ${workflowId}`);
    }
  }

  /**
   * A deleted workflow must not keep an armed poller running its last revision.
   * The poller row goes too, so its dedupe claims stop applying and a recreated
   * workflow gets a fresh poller.
   */
  afterDelete(project: WorkflowProject, workflowId: string, sourceBindingId?: string | null): void {
    const resolved = this.#resolveBinding(project, sourceBindingId);
    const trigger = this.#store.pollTriggers.trigger(
      project.id,
      workflowId,
      resolved.storedBindingId,
    );
    if (trigger !== null) {
      const digest = this.#store.pollTriggers.runtimeFor(trigger.pollerId)?.bundleDigest ?? null;
      this.#store.pollTriggers.remove(trigger.pollerId);
      this.#releaseQuietly(digest, trigger.pollerId);
    }
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  #log(line: string): void {
    this.#deps.log?.(line);
  }

  #statusBase(
    trigger: PollTriggerRecord | null,
    supported: boolean,
    bindingId?: string | null,
  ): Omit<PollTriggerStatus, "armed" | "state" | "issues"> {
    return {
      supported,
      sourceBindingId: trigger?.sourceBindingId ?? bindingId ?? null,
      bundleDigest: trigger?.bundleDigest ?? null,
      executionRevision: trigger?.executionRevision ?? null,
      intervalSeconds: trigger?.intervalSeconds ?? null,
      armedRevision: trigger?.armedRevision ?? null,
      armedAt: trigger?.armedAt ?? null,
      nextDueAt: trigger?.nextDueAt ?? null,
      lastTickAt: trigger?.lastTickAt ?? null,
      lastOutcome: trigger?.lastOutcome ?? null,
      lastRunId: trigger?.lastRunId ?? null,
      consecutiveFailures: trigger?.consecutiveFailures ?? 0,
      lastError: trigger?.lastError ?? null,
      refreshError: trigger?.refreshError ?? null,
    };
  }

  /** Read-only duplicate check for probe-now: never writes a claim. */
  #wouldSkip(
    projectId: string,
    workflowId: string,
    start: NormalizedStartNode,
    key: string,
    storedBindingId?: string | null,
  ): boolean {
    if (start.polling?.dedupe === false) return false;
    const trigger = this.#store.pollTriggers.trigger(projectId, workflowId, storedBindingId);
    if (trigger === null) return false;
    return this.#store.pollTriggers.dedupeRunFor(trigger.pollerId, key) !== null;
  }

  #readSaved(project: WorkflowProject, workflowId: string, resolved: ResolvedBinding): SavedRead {
    try {
      return {
        kind: "document",
        document: this.#deps.workflows.get(
          project,
          workflowId,
          resolved.selector === null ? undefined : { sourceBindingId: resolved.selector },
        ),
      };
    } catch (error) {
      const code = devchestraErrorCode(error);
      if (code === null) throw error;
      if (code === "E_NOT_FOUND") return { kind: "missing" };
      return {
        kind: "unreadable",
        error,
        code,
        issues: [{ code, message: messageOf(error) }],
      };
    }
  }

  #requireDocument(
    project: WorkflowProject,
    workflowId: string,
    resolved: ResolvedBinding,
  ): WorkflowDocumentView {
    const saved = this.#readSaved(project, workflowId, resolved);
    if (saved.kind === "missing") {
      throw new DevChestraError("E_NOT_FOUND", `Workflow '${workflowId}' not found.`);
    }
    if (saved.kind === "unreadable") {
      if (saved.code === VALIDATION_CODE) throw invalidWorkflow(saved.issues);
      throw saved.error;
    }
    if (!saved.document.validation.ok) {
      throw invalidWorkflow(issuesOf(saved.document.validation.errors));
    }
    return saved.document;
  }

  #projectRoot(project: WorkflowProject): string {
    if (project.missing) throw missingProject();
    try {
      return assertProjectPathAllowed(project.path, this.#deps.dataDir);
    } catch (error) {
      if (devchestraErrorCode(error) === "E_NOT_FOUND") throw missingProject();
      throw error;
    }
  }

  async #requireNewWorktree(root: string): Promise<void> {
    try {
      await validateRunWorkspace(this.#deps.workspaceService, root, NEW_WORKTREE);
    } catch (error) {
      if (devchestraErrorCode(error) === "E_NOT_SUPPORTED") throw error;
      throw new DevChestraError(
        "E_CONFLICT",
        "Polling runs need a Git project, because each run starts in a new worktree.",
        { reason: "project_not_git" },
      );
    }
  }

  /**
   * The transitive freeze a real run would perform: the saved root plus every child
   * the engine's walk reaches. The revision covers both, so a child change is seen.
   *
   * Built-in sources keep the definition-only freeze. External sources go
   * through the shared bundle service (`prepareArmed`): root + children are
   * staged from declared assets (scripts/prompts included), and the revision
   * additionally hashes the bundle digest and execution revision, so a
   * script-only edit changes a refreshed revision but never an armed one.
   */
  async #frozen(
    project: WorkflowProject,
    workflowId: string,
    document: WorkflowDocumentView,
    resolved: ResolvedBinding,
    publish: boolean,
  ): Promise<FrozenRevision> {
    if (resolved.external) {
      return this.#frozenExternal(project, workflowId, resolved, publish);
    }
    const prompts = [...workflowNodes(document.workflow.graph)].filter(
      (node) => node.type === "agent" && node.promptFile !== undefined,
    );
    if (prompts.length > 0) {
      throw new DevChestraError(
        "E_NOT_SUPPORTED",
        "promptFile is not supported for polling triggers yet; inline the prompt and save.",
        { nodeIds: prompts.map((node) => node.id) },
      );
    }
    const normalized = normalizeWorkflow(document.workflow);
    if (!normalized.ok) {
      throw invalidWorkflow([
        {
          code: devchestraErrorCode(normalized.error) ?? VALIDATION_CODE,
          message: normalized.error.message,
        },
      ]);
    }
    const snapshot = normalized.value;
    let bundle: Record<string, unknown>;
    try {
      bundle = await this.#deps.ports.freeze.freeze(project.id, workflowId, snapshot, {
        sourceBindingId: resolved.selector,
      });
    } catch (error) {
      const code = devchestraErrorCode(error);
      if (code === null) throw error;
      throw invalidWorkflow([{ code, message: messageOf(error) }]);
    }
    const revision = hashJson({ snapshot, bundle });
    return {
      snapshot,
      snapshotRaw: document.text,
      bundle,
      revision,
      bundleDigest: null,
      executionRevision: null,
      provenance: null,
    };
  }

  async #frozenExternal(
    project: WorkflowProject,
    workflowId: string,
    resolved: ResolvedBinding,
    publish: boolean,
  ): Promise<FrozenRevision> {
    const prepare = this.#deps.ports.freeze.prepareArmed;
    if (prepare === undefined) {
      throw new DevChestraError(
        "E_NOT_SUPPORTED",
        "Polling triggers for external workflow sources are not available on this server.",
        { reason: "external_source_unsupported" },
      );
    }
    if (publish && this.#deps.ports.bundles === undefined) {
      // Without retention bookkeeping the canonical bundle could be garbage
      // collected under an armed poller; refuse instead of arming weakly.
      throw new DevChestraError(
        "E_NOT_SUPPORTED",
        "External-source polling triggers need bundle retention, which this server is not configured with.",
        { reason: "external_source_unsupported" },
      );
    }
    const bindingId = resolved.resolution.bindingId;
    if (bindingId === null) {
      throw new DevChestraError(
        "E_CONFLICT",
        "The external workflow source binding could not be resolved.",
        { reason: "binding_unresolved" },
      );
    }
    let prepared: Awaited<ReturnType<typeof prepare>>;
    try {
      prepared = await prepare({
        projectId: project.id,
        projectKind: project.kind,
        workflowId,
        sourceBindingId: bindingId,
        sourceId: resolved.resolution.sourceId,
        alias: resolved.resolution.alias,
        sourceRoot: resolved.resolution.root,
        publish,
      });
    } catch (error) {
      const code = devchestraErrorCode(error);
      if (code === null) throw error;
      throw invalidWorkflow([{ code, message: messageOf(error) }]);
    }
    const provenance = prepared.provenance;
    const consistent =
      prepared.bundleDigest !== "" &&
      prepared.executionRevision !== "" &&
      provenance.sourceBindingId === bindingId &&
      provenance.workflowId === workflowId &&
      provenance.bundleDigest === prepared.bundleDigest &&
      provenance.executionRevision === prepared.executionRevision &&
      prepared.snapshot.id === workflowId;
    if (!consistent) {
      throw new DevChestraError(
        "E_INTERNAL",
        "The bundle service returned incomplete frozen metadata for the external workflow; the trigger was not armed.",
        { reason: "bundle_metadata_incomplete" },
      );
    }
    const revision = hashJson({
      snapshot: prepared.snapshot,
      bundle: prepared.bundle,
      bundleDigest: prepared.bundleDigest,
      executionRevision: prepared.executionRevision,
    });
    return {
      snapshot: prepared.snapshot,
      snapshotRaw: prepared.snapshotRaw,
      bundle: prepared.bundle,
      revision,
      bundleDigest: prepared.bundleDigest,
      executionRevision: prepared.executionRevision,
      provenance,
    };
  }

  /** Caller holds the source's workflow lock. */
  async #refreshArmed(
    project: WorkflowProject,
    workflowId: string,
    resolved: ResolvedBinding,
  ): Promise<void> {
    const trigger = this.#store.pollTriggers.trigger(
      project.id,
      workflowId,
      resolved.storedBindingId,
    );
    if (trigger === null || !trigger.armed || trigger.armedRevision === null) throw notArmed();
    let frozen: FrozenRevision;
    try {
      const document = this.#requireDocument(project, workflowId, resolved);
      if (pollingOf(document.workflow) === null) throw notSupported();
      if (resolved.external && !resolved.resolution.enabled) throw sourceDisabled();
      frozen = await this.#frozen(project, workflowId, document, resolved, true);
    } catch (error) {
      this.#store.pollTriggers.setRefreshError(trigger.pollerId, refreshFailureMessage(error));
      throw error;
    }
    const previousDigest =
      this.#store.pollTriggers.runtimeFor(trigger.pollerId)?.bundleDigest ?? null;
    this.#retainForArm(frozen, trigger.pollerId);
    let replaced: boolean;
    try {
      replaced = this.#store.pollTriggers.replaceRevision(trigger.pollerId, trigger.armedRevision, {
        armedRevision: frozen.revision,
        snapshot: frozen.snapshot,
        snapshotRaw: frozen.snapshotRaw,
        bundle: frozen.bundle,
        intervalSeconds: trigger.intervalSeconds ?? 60,
        bundleDigest: frozen.bundleDigest,
        executionRevision: frozen.executionRevision,
        provenance: frozen.provenance === null ? null : { ...frozen.provenance },
      });
    } catch (error) {
      if (previousDigest !== frozen.bundleDigest) {
        this.#releaseQuietly(frozen.bundleDigest, trigger.pollerId);
      }
      throw error;
    }
    if (!replaced) {
      if (previousDigest !== frozen.bundleDigest) {
        this.#releaseQuietly(frozen.bundleDigest, trigger.pollerId);
      }
      const current = this.#store.pollTriggers.trigger(
        project.id,
        workflowId,
        resolved.storedBindingId,
      );
      throw new DevChestraError(
        "E_CONFLICT",
        "The polling trigger changed while it was refreshing. Retry the refresh.",
        { reason: current?.armed === true ? "revision_changed" : "not_armed" },
      );
    }
    if (previousDigest !== null && previousDigest !== frozen.bundleDigest) {
      this.#releaseQuietly(previousDigest, trigger.pollerId);
    }
  }

  /**
   * Resolves the caller selector to the stored trigger identity. With a
   * registry resolver the built-in binding row (any of its ids) normalizes
   * to the NULL legacy key; without one only bare selectors are built-in and
   * external selectors are refused.
   */
  #resolveBinding(project: WorkflowProject, selector: string | null | undefined): ResolvedBinding {
    const sel = selector ?? null;
    const resolver = this.#deps.sources;
    if (resolver !== undefined) {
      const resolution = resolver.resolve(project, sel);
      const external = resolution.kind !== "builtin";
      return {
        resolution,
        storedBindingId: external ? resolution.bindingId : null,
        external,
        selector: sel,
      };
    }
    const builtin = sel === null || sel === "" || sel === "builtin";
    if (!builtin) {
      throw new DevChestraError(
        "E_NOT_SUPPORTED",
        "External workflow sources are not available on this server.",
        { reason: "external_source_unsupported" },
      );
    }
    return {
      resolution: {
        kind: "builtin",
        bindingId: null,
        sourceId: null,
        alias: null,
        enabled: true,
        root: project.path,
        missing: project.missing,
      },
      storedBindingId: null,
      external: false,
      selector: sel,
    };
  }

  #retainForArm(frozen: FrozenRevision, pollerId: string): void {
    if (frozen.bundleDigest === null) return;
    this.#deps.ports.bundles?.retain(frozen.bundleDigest, "poll", pollerId);
  }

  #releaseQuietly(digest: string | null, pollerId: string): void {
    if (digest === null) return;
    try {
      this.#deps.ports.bundles?.release(digest, "poll", pollerId);
    } catch {
      this.#log(`poll bundle retention release did not complete for poller ${pollerId}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Module helpers
// ---------------------------------------------------------------------------

function messageOf(error: unknown): string {
  return error instanceof Error && error.message !== ""
    ? error.message
    : "The request could not be completed.";
}

function refreshFailureMessage(error: unknown): string {
  const text =
    devchestraErrorCode(error) === null
      ? "The saved workflow could not be frozen for refresh."
      : messageOf(error);
  return text.slice(0, REFRESH_MESSAGE_MAX);
}

function issuesOf(
  errors: readonly { readonly code: string; readonly message: string }[],
): PollIssue[] {
  return errors.map((issue) => ({ code: issue.code, message: issue.message }));
}

function invalidWorkflow(issues: readonly PollIssue[]): DevChestraError {
  const first = issues[0]?.message ?? "unknown error";
  return new DevChestraError("E_WORKFLOW_INVALID", `Workflow is invalid: ${first}`, {
    issues: [...issues],
  });
}

function notSupported(): DevChestraError {
  return new DevChestraError(
    "E_CONFLICT",
    "This workflow does not enable polling triggers. Set polling.enabled on its start node and save it.",
    { reason: "not_supported" },
  );
}

function sourceDisabled(): DevChestraError {
  return new DevChestraError(
    "E_CONFLICT",
    "The workflow source binding is disabled. Enable it in project settings before using triggers.",
    { reason: "source_disabled" },
  );
}

function notArmed(): DevChestraError {
  return new DevChestraError("E_CONFLICT", "The polling trigger is not armed.", {
    reason: "not_armed",
  });
}

function missingProject(): DevChestraError {
  return new DevChestraError(
    "E_CONFLICT",
    "Project path is missing; relink the project before using polling triggers.",
    { reason: "project_missing" },
  );
}

function declaresPolling(workflow: WorkflowFile): boolean {
  return pollingOf(workflow) !== null;
}

function pollingOf(workflow: WorkflowFile): { probe: { type: "shell" | "agent" } } | null {
  const start = workflow.graph.nodes.find((node) => node.type === "start");
  if (start?.type !== "start" || start.polling?.enabled !== true) return null;
  return { probe: { type: start.polling.probe.type } };
}

function snapshotName(snapshot: unknown): string | null {
  if (!isRecord(snapshot) || typeof snapshot.name !== "string") return null;
  const trimmed = snapshot.name.trim();
  return trimmed === "" ? null : trimmed;
}

function startOfSnapshot(snapshot: unknown): NormalizedStartNode | null {
  if (!isRecord(snapshot) || !isRecord(snapshot.graph) || !Array.isArray(snapshot.graph.nodes)) {
    return null;
  }
  for (const node of snapshot.graph.nodes) {
    if (isRecord(node) && node.type === "start") return node as unknown as NormalizedStartNode;
  }
  return null;
}

function checkInterval(probeType: "shell" | "agent", intervalSeconds: number): void {
  const bounds = LIMITS[probeType];
  if (
    !Number.isSafeInteger(intervalSeconds) ||
    intervalSeconds < bounds.min ||
    intervalSeconds > bounds.max
  ) {
    throw new DevChestraError(
      "E_VALIDATION",
      `intervalSeconds must be a whole number of seconds from ${bounds.min} to ${bounds.max} for ${probeType} probes.`,
    );
  }
}
