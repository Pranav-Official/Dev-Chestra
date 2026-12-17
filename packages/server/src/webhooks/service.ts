import type {
  ArmedWebhookTriggerItem,
  ExecutionSettings,
  ExecutionSettingsResponse,
  RunWorkspaceSelection,
  WebhookDeliveryResponse,
  WebhookIssue,
  WebhookSettings,
  WebhookTriggerResponse,
  WebhookTriggerStatus,
} from "@devchestra/api";
import { hashJson, isRecord, type JsonObject } from "@devchestra/core";
import {
  type NormalizedStartNode,
  type NormalizedWorkflow,
  normalizeWorkflow,
  resolveWebhookParams,
  type WorkflowFile,
  workflowNodes,
} from "@devchestra/schema";
import { EXECUTION_LIMITS, type TriggerAuth, type TriggerRecord } from "@devchestra/store";
import type { BrowserWorkspacePort, ProjectView } from "../browser/ports.js";
import { assertProjectPathAllowed } from "../browser/workflow.js";
import { validateRunWorkspace } from "../browser/workspaces.js";
import { DevChestraError, devchestraErrorCode } from "../errors.js";
import type { WorkflowDocumentView, WorkflowProject } from "../workflows/service.js";
import type {
  BrowserWebhookPorts,
  TriggerSourceProvenance,
  TriggerSourceResolution,
  TriggerSourceResolverPort,
  WebhookRunDelivery,
  WebhookRunLaunch,
} from "./ports.js";
import {
  digestEquals,
  hmacSha256Hex,
  isDeliveryId,
  newHookId,
  newSigningSecret,
  sha256Hex,
  signatureFromHeader,
} from "./secrets.js";

const NEW_WORKTREE: RunWorkspaceSelection = { mode: "new-worktree" };
const REFRESH_MESSAGE_MAX = 500;
const VALIDATION_CODE = "E_VALIDATION";

/** Per-operation source selector: omitted/null/"builtin" selects the built-in source. */
export interface TriggerOperationOptions {
  readonly sourceBindingId?: string | null;
}

/**
 * The managed-workflow surface the trigger services use. Structurally the
 * managed service (which gained the trailing source options); kept narrow so
 * tests can fake documents and locks without the file service.
 */
export interface TriggerWorkflowAccess {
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

export interface WebhookServiceDeps {
  readonly ports: BrowserWebhookPorts;
  readonly workflows: TriggerWorkflowAccess;
  readonly dataDir: string;
  readonly getProject: (projectId: string) => ProjectView | null | Promise<ProjectView | null>;
  /** Current status of a run, or null when it is unknown. Used for duplicate responses. */
  readonly getRunStatus: (runId: string) => string | null | Promise<string | null>;
  /**
   * Registry resolver for source identity. Absent means built-in only:
   * external selectors are refused instead of guessing a source.
   */
  readonly sources?: TriggerSourceResolverPort | undefined;
  readonly workspaceService?: BrowserWorkspacePort | undefined;
  readonly log?: ((line: string) => void) | undefined;
}

/** Raw facts about one delivery, as read by the ingress route. Never logged. */
export interface WebhookDeliveryInput {
  readonly rawBody: Uint8Array;
  /** Raw values of the accepted signature headers, in the order they were checked. */
  readonly signatures: readonly (string | undefined)[];
  /** First present delivery-ID header value, if any. */
  readonly deliveryId: string | undefined;
  /** Allowlisted headers only, lowercase names. */
  readonly headers: Readonly<Record<string, string | undefined>>;
}

export interface WebhookDeliveryOutcome {
  readonly status: 200 | 202;
  readonly body: WebhookDeliveryResponse;
}

type StatusBase = Omit<WebhookTriggerStatus, "armed" | "state" | "issues">;

type SavedRead =
  | { readonly kind: "missing" }
  | {
      readonly kind: "unreadable";
      readonly error: unknown;
      readonly code: string;
      readonly issues: WebhookIssue[];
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
  readonly provenance: TriggerSourceProvenance | null;
}

interface ResolvedBinding {
  readonly resolution: TriggerSourceResolution;
  /** Stored trigger key: null for built-in, the stable binding id otherwise. */
  readonly storedBindingId: string | null;
  readonly external: boolean;
  /** Raw caller selector, passed through to the managed-workflow access. */
  readonly selector: string | null;
}

/**
 * Webhook trigger lifecycle for saved workflows, and the delivery pipeline the
 * public ingress uses. Every state change goes through the store's transactional
 * methods. Credentials are returned only by the call that creates or rotates them.
 */
export class WebhookService {
  readonly #deps: WebhookServiceDeps;

  constructor(deps: WebhookServiceDeps) {
    this.#deps = deps;
  }

  get #store(): BrowserWebhookPorts["store"] {
    return this.#deps.ports.store;
  }

  /** Credentials and armed state for a hook ID, read before the body. Never serialize it. */
  authFor(hookId: string): TriggerAuth | null {
    return this.#store.webhooks.authFor(hookId);
  }

  async status(
    project: WorkflowProject,
    workflowId: string,
    origin: string,
    opts?: TriggerOperationOptions,
  ): Promise<WebhookTriggerStatus> {
    const resolved = this.#resolveBinding(project, opts?.sourceBindingId);
    const trigger = this.#store.webhooks.trigger(project.id, workflowId, resolved.storedBindingId);
    const saved = this.#readSaved(project, workflowId, resolved);
    if (saved.kind === "missing" && trigger === null) {
      throw new DevChestraError("E_NOT_FOUND", `Workflow '${workflowId}' not found.`);
    }
    const supported = saved.kind === "document" && declaresWebhook(saved.document.workflow);
    const base = this.#statusBase(trigger, supported, origin, resolved.storedBindingId);
    if (trigger === null || !trigger.armed) {
      return { ...base, armed: false, state: "off", issues: [] };
    }
    const invalid = (issues: WebhookIssue[]): WebhookTriggerStatus => ({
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
          code: "E_WEBHOOK_NOT_ENABLED",
          message: "The saved workflow no longer enables webhook triggers.",
        },
      ]);
    }
    try {
      const frozen = await this.#frozen(project, workflowId, document, resolved, false);
      return {
        ...base,
        armed: true,
        state: frozen.revision === trigger.armedRevision ? "current" : "stale",
        issues: [],
      };
    } catch (error) {
      const code = devchestraErrorCode(error);
      if (code === null) throw error;
      return invalid([{ code, message: messageOf(error) }]);
    }
  }

  /** Lists all currently armed webhook triggers across registered projects with live status. */
  async listArmed(
    projects: readonly ProjectView[],
    origin: string,
  ): Promise<ArmedWebhookTriggerItem[]> {
    const byProject = new Map(projects.map((p) => [p.id, p] as const));
    const armed = this.#store.webhooks.listArmed();
    const items: ArmedWebhookTriggerItem[] = [];
    for (const trigger of armed) {
      const project = byProject.get(trigger.projectId);
      if (project === undefined) continue;
      const wp: WorkflowProject = {
        id: project.id,
        path: project.path,
        kind: project.kind,
        missing: project.missing,
      };
      let status: WebhookTriggerStatus;
      try {
        status = await this.status(wp, trigger.workflowId, origin, {
          sourceBindingId: trigger.sourceBindingId,
        });
      } catch {
        status = {
          ...this.#statusBase(trigger, false, origin),
          armed: true,
          state: "invalid",
          issues: [],
        };
      }
      if (!status.armed) continue;
      const workflowName =
        isRecord(trigger.snapshot) &&
        typeof trigger.snapshot.name === "string" &&
        trigger.snapshot.name.trim() !== ""
          ? trigger.snapshot.name.trim()
          : trigger.workflowId;
      items.push({
        kind: "webhook",
        projectId: project.id,
        projectName: project.name,
        sourceBindingId: trigger.sourceBindingId,
        workflowId: trigger.workflowId,
        workflowName,
        armedRevision: status.armedRevision,
        bundleDigest: status.bundleDigest ?? null,
        executionRevision: status.executionRevision ?? null,
        hookId: trigger.hookId,
        url: status.url,
        state: status.state,
        armedAt: status.armedAt,
        lastDeliveryAt: status.lastDeliveryAt,
        refreshError: status.refreshError,
      });
    }
    return items;
  }

  /** Arms the saved workflow. Creates the hook and credentials on the first arm only. */
  async arm(
    project: WorkflowProject,
    workflowId: string,
    origin: string,
    opts?: TriggerOperationOptions,
  ): Promise<WebhookTriggerResponse> {
    const resolved = this.#resolveBinding(project, opts?.sourceBindingId);
    return this.#deps.workflows.exclusive(
      project,
      async () => {
        const document = this.#requireDocument(project, workflowId, resolved);
        if (!declaresWebhook(document.workflow)) throw notSupported();
        await this.#requireNewWorktree(this.#projectRoot(project));
        if (resolved.external && !resolved.resolution.enabled) throw sourceDisabled();
        const frozen = await this.#frozen(project, workflowId, document, resolved, true);
        const existing = this.#store.webhooks.trigger(
          project.id,
          workflowId,
          resolved.storedBindingId,
        );
        let hookId: string;
        // The secret is generated and returned once, when the hook is first created.
        let secret: string | null = null;
        if (existing === null) {
          hookId = newHookId();
          secret = newSigningSecret();
          this.#store.webhooks.create({
            hookId,
            projectId: project.id,
            workflowId,
            sourceBindingId: resolved.storedBindingId,
            signingSecret: secret,
          });
        } else {
          hookId = existing.hookId;
        }
        const previousDigest =
          existing === null
            ? null
            : (this.#store.webhooks.runtimeFor(hookId)?.bundleDigest ?? null);
        this.#retainForArm(frozen, hookId);
        try {
          this.#store.webhooks.arm(hookId, {
            armedRevision: frozen.revision,
            snapshot: frozen.snapshot,
            snapshotRaw: frozen.snapshotRaw,
            bundle: frozen.bundle,
            bundleDigest: frozen.bundleDigest,
            executionRevision: frozen.executionRevision,
            provenance: frozen.provenance === null ? null : { ...frozen.provenance },
          });
        } catch (error) {
          this.#releaseQuietly(frozen.bundleDigest, hookId);
          throw error;
        }
        if (previousDigest !== null && previousDigest !== frozen.bundleDigest) {
          this.#releaseQuietly(previousDigest, hookId);
        }
        return {
          status: await this.status(project, workflowId, origin, opts),
          secret,
        };
      },
      resolved.selector === null ? undefined : { sourceBindingId: resolved.selector },
    );
  }

  /** Disarms the trigger. Idempotent: a workflow with no trigger reports `off`. */
  async disarm(
    project: WorkflowProject,
    workflowId: string,
    origin: string,
    opts?: TriggerOperationOptions,
  ): Promise<WebhookTriggerStatus> {
    const resolved = this.#resolveBinding(project, opts?.sourceBindingId);
    const trigger = this.#store.webhooks.trigger(project.id, workflowId, resolved.storedBindingId);
    if (trigger?.armed === true) this.#store.webhooks.disarm(trigger.hookId);
    return this.status(project, workflowId, origin, opts);
  }

  /** Replaces the secret. The old secret stops verifying when this returns. */
  async rotate(
    project: WorkflowProject,
    workflowId: string,
    origin: string,
    opts?: TriggerOperationOptions,
  ): Promise<WebhookTriggerResponse> {
    const resolved = this.#resolveBinding(project, opts?.sourceBindingId);
    const trigger = this.#store.webhooks.trigger(project.id, workflowId, resolved.storedBindingId);
    if (trigger === null) {
      throw new DevChestraError("E_NOT_FOUND", "No webhook trigger exists for this workflow.");
    }
    const secret = newSigningSecret();
    this.#store.webhooks.rotateCredentials(trigger.hookId, secret);
    return { status: await this.status(project, workflowId, origin, opts), secret };
  }

  /**
   * Re-freezes an armed trigger from the saved files (for external sources:
   * the full bundle, so script-only edits land here and only here). Keeps the
   * old revision on failure.
   */
  async refresh(
    project: WorkflowProject,
    workflowId: string,
    origin: string,
    opts?: TriggerOperationOptions,
  ): Promise<WebhookTriggerStatus> {
    const resolved = this.#resolveBinding(project, opts?.sourceBindingId);
    await this.#deps.workflows.exclusive(
      project,
      () => this.#refreshArmed(project, workflowId, resolved),
      resolved.selector === null ? undefined : { sourceBindingId: resolved.selector },
    );
    return this.status(project, workflowId, origin, opts);
  }

  /** Disarms every webhook trigger of one binding. Detach wiring calls this. */
  disarmForBinding(projectId: string, sourceBindingId?: string | null): void {
    this.#store.webhooks.disarmForBinding(projectId, sourceBindingId);
  }

  /**
   * Best-effort refresh after a successful save of the root workflow. A failure is
   * recorded on the trigger and never reaches the save response. The binding is
   * part of the identity: a built-in save never refreshes an external trigger.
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
          const trigger = this.#store.webhooks.trigger(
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
      this.#log(`webhook refresh after save did not complete for workflow ${workflowId}`);
    }
  }

  /**
   * A deleted workflow must not keep an armed hook running its last revision. The trigger
   * row goes too, so its hook ID and secret stop working and a recreated workflow gets new ones.
   */
  afterDelete(project: WorkflowProject, workflowId: string, sourceBindingId?: string | null): void {
    const resolved = this.#resolveBinding(project, sourceBindingId);
    const trigger = this.#store.webhooks.trigger(project.id, workflowId, resolved.storedBindingId);
    if (trigger !== null) {
      const digest = this.#store.webhooks.runtimeFor(trigger.hookId)?.bundleDigest ?? null;
      this.#store.webhooks.remove(trigger.hookId);
      this.#releaseQuietly(digest, trigger.hookId);
    }
  }

  /**
   * Authenticates and launches one delivery. Checks run in the contract order, so
   * a disarmed hook is refused before its body is parsed. Refusals throw a
   * DevChestraError; other engine refusals are re-thrown for the ingress to map by code.
   */
  async deliver(auth: TriggerAuth, input: WebhookDeliveryInput): Promise<WebhookDeliveryOutcome> {
    if (!authenticates(auth, input)) {
      throw new DevChestraError("E_AUTH", "Webhook authentication failed.");
    }
    // The armed snapshot and bundle load only after the signature has verified.
    const runtime = this.#store.webhooks.runtimeFor(auth.hookId);
    if (runtime === null) {
      throw new DevChestraError("E_NOT_FOUND", "Webhook trigger does not exist.");
    }
    if (!runtime.armed || runtime.armedRevision === null || runtime.snapshotRaw === null) {
      throw new DevChestraError("E_CONFLICT", "The webhook trigger is disarmed.", {
        reason: "disarmed",
      });
    }
    const body = parseObjectBody(input.rawBody);
    if (input.deliveryId !== undefined && !isDeliveryId(input.deliveryId)) {
      throw new DevChestraError("E_VALIDATION", "Delivery ID is invalid.");
    }
    const project = await this.#deps.getProject(runtime.projectId);
    if (project === null) throw missingProject();
    // External deliveries run the exact armed bundle. A row whose frozen
    // metadata was lost (or whose binding was detached/disabled after arming,
    // which disarms it) must never fall back to the live source checkout.
    const externalProvenance =
      runtime.sourceBindingId === null ? null : this.#armedProvenance(runtime);
    if (runtime.sourceBindingId !== null) {
      this.#requireBindingActive(project, runtime.sourceBindingId);
    }
    await this.#requireNewWorktree(this.#projectRoot(project));
    const start = startOfSnapshot(runtime.snapshot);
    if (start === null) {
      throw new DevChestraError("E_INTERNAL", "The armed workflow has no start node.");
    }
    const params = resolveWebhookParams(start, { body, headers: input.headers });
    if (!params.ok) {
      throw new DevChestraError(
        "E_VALIDATION",
        "The webhook payload does not satisfy the workflow parameters.",
        { issues: params.errors },
      );
    }
    // External deliveries mix the armed execution revision into the claim
    // fingerprint, so the same body can never replay onto a run of a
    // different frozen bundle.
    const bodyDigest = sha256Hex(input.rawBody);
    const delivery: WebhookRunDelivery = {
      hookId: runtime.hookId,
      fingerprint:
        externalProvenance === null
          ? bodyDigest
          : sha256Hex(`${externalProvenance.executionRevision}:${bodyDigest}`),
      armedRevision: runtime.armedRevision,
      ...(input.deliveryId === undefined ? {} : { deliveryId: input.deliveryId }),
    };
    let launch: WebhookRunLaunch;
    try {
      launch = await this.#deps.ports.runs.launch({
        projectId: runtime.projectId,
        workflowId: runtime.workflowId,
        snapshot: runtime.snapshot as NormalizedWorkflow,
        snapshotRaw: runtime.snapshotRaw,
        params: params.value as JsonObject,
        workspace: { mode: "new-worktree" },
        workflowDependencies: runtime.bundle,
        ...(runtime.sourceBindingId === null ? {} : { sourceBindingId: runtime.sourceBindingId }),
        ...(externalProvenance === null ? {} : { sourceProvenance: externalProvenance }),
        delivery,
      });
    } catch (error) {
      // Anything without a specific mapping is re-thrown for the ingress to map by code.
      throw launchError(error) ?? error;
    }
    // The ingress answers before the run finishes; a failed run must not surface as unhandled.
    void launch.completion.then(undefined, () => undefined);
    // Launch may already have started the run, so report its current status, not the enqueue state.
    const status = (await this.#deps.getRunStatus(launch.runId)) ?? "queued";
    if (launch.duplicate) {
      return { status: 200, body: { runId: launch.runId, duplicate: true, status } };
    }
    return { status: 202, body: { runId: launch.runId, duplicate: false, status } };
  }

  executionSettings(): ExecutionSettingsResponse {
    return { settings: this.#store.executionSettings.get(), limits: executionLimits() };
  }

  /** Saves the limits, then lets the engine start queued runs that now fit. */
  saveExecutionSettings(input: ExecutionSettings): ExecutionSettingsResponse {
    const settings = this.#store.executionSettings.set(input);
    try {
      this.#deps.ports.runs.pumpQueue();
    } catch {
      this.#log("queue pump after an execution settings change did not complete");
    }
    return { settings, limits: executionLimits() };
  }

  webhookSettings(): WebhookSettings {
    return this.#store.webhookSettings.get();
  }

  saveWebhookSettings(input: WebhookSettings): WebhookSettings {
    return this.#store.webhookSettings.set(input);
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  #log(line: string): void {
    this.#deps.log?.(line);
  }

  #statusBase(
    trigger: TriggerRecord | null,
    supported: boolean,
    origin: string,
    bindingId?: string | null,
  ): StatusBase {
    const prefix = this.#store.webhookSettings.get().publicBaseUrl ?? origin;
    return {
      supported,
      sourceBindingId: trigger?.sourceBindingId ?? bindingId ?? null,
      bundleDigest: trigger?.bundleDigest ?? null,
      executionRevision: trigger?.executionRevision ?? null,
      hookId: trigger?.hookId ?? null,
      url: trigger === null ? null : `${prefix}/webhooks/${trigger.hookId}`,
      armedRevision: trigger?.armedRevision ?? null,
      armedAt: trigger?.armedAt ?? null,
      lastDeliveryAt: trigger?.lastDeliveryAt ?? null,
      refreshError: trigger?.refreshError ?? null,
    };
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
        "Webhook runs need a Git project, because each run starts in a new worktree.",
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
        "promptFile is not supported for webhook triggers yet; inline the prompt and save.",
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
    const revision = await hashJson({ snapshot, bundle });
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
        "Webhook triggers for external workflow sources are not available on this server.",
        { reason: "external_source_unsupported" },
      );
    }
    if (publish && this.#deps.ports.bundles === undefined) {
      // Without retention bookkeeping the canonical bundle could be garbage
      // collected under an armed trigger; refuse instead of arming weakly.
      throw new DevChestraError(
        "E_NOT_SUPPORTED",
        "External-source webhook triggers need bundle retention, which this server is not configured with.",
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
    const revision = await hashJson({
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
    const trigger = this.#store.webhooks.trigger(project.id, workflowId, resolved.storedBindingId);
    if (trigger === null || !trigger.armed || trigger.armedRevision === null) throw notArmed();
    let frozen: FrozenRevision;
    try {
      const document = this.#requireDocument(project, workflowId, resolved);
      if (!declaresWebhook(document.workflow)) throw notSupported();
      if (resolved.external && !resolved.resolution.enabled) throw sourceDisabled();
      frozen = await this.#frozen(project, workflowId, document, resolved, true);
    } catch (error) {
      this.#store.webhooks.setRefreshError(trigger.hookId, refreshFailureMessage(error));
      throw error;
    }
    const previousDigest = this.#store.webhooks.runtimeFor(trigger.hookId)?.bundleDigest ?? null;
    this.#retainForArm(frozen, trigger.hookId);
    let replaced: boolean;
    try {
      replaced = this.#store.webhooks.replaceRevision(trigger.hookId, trigger.armedRevision, {
        armedRevision: frozen.revision,
        snapshot: frozen.snapshot,
        snapshotRaw: frozen.snapshotRaw,
        bundle: frozen.bundle,
        bundleDigest: frozen.bundleDigest,
        executionRevision: frozen.executionRevision,
        provenance: frozen.provenance === null ? null : { ...frozen.provenance },
      });
    } catch (error) {
      if (previousDigest !== frozen.bundleDigest) {
        this.#releaseQuietly(frozen.bundleDigest, trigger.hookId);
      }
      throw error;
    }
    if (!replaced) {
      if (previousDigest !== frozen.bundleDigest) {
        this.#releaseQuietly(frozen.bundleDigest, trigger.hookId);
      }
      const current = this.#store.webhooks.trigger(
        project.id,
        workflowId,
        resolved.storedBindingId,
      );
      throw new DevChestraError(
        "E_CONFLICT",
        "The webhook trigger changed while it was refreshing. Retry the refresh.",
        { reason: current?.armed === true ? "revision_changed" : "not_armed" },
      );
    }
    if (previousDigest !== null && previousDigest !== frozen.bundleDigest) {
      this.#releaseQuietly(previousDigest, trigger.hookId);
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

  /** Reads and validates the frozen provenance stored with an external trigger. */
  #armedProvenance(runtime: {
    sourceBindingId: string | null;
    workflowId: string;
    bundleDigest: string | null;
    executionRevision: string | null;
    provenance: Record<string, unknown> | null;
  }): TriggerSourceProvenance {
    const stored = runtime.provenance;
    const inconsistent = (): DevChestraError =>
      new DevChestraError(
        "E_CONFLICT",
        "The armed external trigger is missing its frozen bundle metadata. Refresh the trigger before accepting deliveries.",
        { reason: "bundle_metadata_missing" },
      );
    if (
      stored === null ||
      runtime.bundleDigest === null ||
      runtime.bundleDigest === "" ||
      runtime.executionRevision === null ||
      runtime.executionRevision === "" ||
      stored.sourceBindingId !== runtime.sourceBindingId ||
      stored.workflowId !== runtime.workflowId ||
      stored.bundleDigest !== runtime.bundleDigest ||
      stored.executionRevision !== runtime.executionRevision ||
      typeof stored.bundleDigest !== "string" ||
      typeof stored.executionRevision !== "string"
    ) {
      throw inconsistent();
    }
    return stored as unknown as TriggerSourceProvenance;
  }

  /** Refuses deliveries through a binding that no longer resolves as active. */
  #requireBindingActive(project: ProjectView, bindingId: string): void {
    const resolver = this.#deps.sources;
    if (resolver === undefined) return;
    let resolution: TriggerSourceResolution;
    try {
      resolution = resolver.resolve(
        { id: project.id, path: project.path, kind: project.kind, missing: project.missing },
        bindingId,
      );
    } catch (error) {
      if (devchestraErrorCode(error) === "E_NOT_FOUND") {
        throw new DevChestraError(
          "E_CONFLICT",
          "The webhook trigger's workflow source is no longer attached to this project.",
          { reason: "binding_detached" },
        );
      }
      throw error;
    }
    if (!resolution.enabled) throw sourceDisabled();
  }

  #retainForArm(frozen: FrozenRevision, hookId: string): void {
    if (frozen.bundleDigest === null) return;
    this.#deps.ports.bundles?.retain(frozen.bundleDigest, "webhook", hookId);
  }

  #releaseQuietly(digest: string | null, hookId: string): void {
    if (digest === null) return;
    try {
      this.#deps.ports.bundles?.release(digest, "webhook", hookId);
    } catch {
      this.#log(`webhook bundle retention release did not complete for hook ${hookId}`);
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
): WebhookIssue[] {
  return errors.map((issue) => ({ code: issue.code, message: issue.message }));
}

function invalidWorkflow(issues: readonly WebhookIssue[]): DevChestraError {
  const first = issues[0]?.message ?? "unknown error";
  return new DevChestraError("E_WORKFLOW_INVALID", `Workflow is invalid: ${first}`, {
    issues: [...issues],
  });
}

function notSupported(): DevChestraError {
  return new DevChestraError(
    "E_CONFLICT",
    "This workflow does not enable webhook triggers. Set webhook.enabled on its start node and save it.",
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
  return new DevChestraError("E_CONFLICT", "The webhook trigger is not armed.", {
    reason: "not_armed",
  });
}

function missingProject(): DevChestraError {
  return new DevChestraError(
    "E_CONFLICT",
    "Project path is missing; relink the project before using webhook triggers.",
    { reason: "project_missing" },
  );
}

function declaresWebhook(workflow: WorkflowFile): boolean {
  const start = workflow.graph.nodes.find((node) => node.type === "start");
  return start?.type === "start" && start.webhook?.enabled === true;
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

function executionLimits(): ExecutionSettingsResponse["limits"] {
  const bounds = (key: "maxConcurrentRuns" | "maxQueueDepth") => ({
    min: EXECUTION_LIMITS[key].min,
    max: EXECUTION_LIMITS[key].max,
    default: EXECUTION_LIMITS[key].fallback,
  });
  return { maxConcurrentRuns: bounds("maxConcurrentRuns"), maxQueueDepth: bounds("maxQueueDepth") };
}

/**
 * A valid HMAC-SHA256 of the raw body, keyed by the trigger's secret, in one of the
 * accepted signature headers. This is the only credential a sender needs (GitHub's
 * `X-Hub-Signature-256`). The comparison is constant-time.
 */
function authenticates(auth: TriggerAuth, input: WebhookDeliveryInput): boolean {
  const provided = input.signatures
    .map((value) => signatureFromHeader(value))
    .filter((value): value is string => value !== null);
  if (provided.length === 0) return false;
  const expected = hmacSha256Hex(auth.signingSecret, input.rawBody);
  return provided.some((candidate) => digestEquals(candidate, expected));
}

function parseObjectBody(raw: Uint8Array): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  } catch {
    throw new DevChestraError("E_VALIDATION", "Webhook body must be valid UTF-8 JSON.");
  }
  if (!isRecord(parsed)) {
    throw new DevChestraError("E_VALIDATION", "Webhook body must be a JSON object.");
  }
  return parsed;
}

/**
 * Maps the engine refusals that need a specific wire shape: queue-full (with its
 * Retry-After), conflicts (with their reason) and provider or workflow validation.
 * Null for every other refusal, which the ingress maps through the API error table.
 */
function launchError(error: unknown): DevChestraError | null {
  if (error instanceof DevChestraError) return error;
  const code = devchestraErrorCode(error);
  if (code === "E_QUEUE_FULL") {
    return new DevChestraError("E_QUEUE_FULL", "The run queue is full. Retry the delivery later.");
  }
  if (code === "E_CONFLICT") {
    const reason = reasonOf(error);
    return new DevChestraError(
      "E_CONFLICT",
      messageOf(error),
      reason === undefined ? undefined : { reason },
    );
  }
  if (
    code === "E_CLI_DISABLED" ||
    code === "E_MODEL_TIER" ||
    code === "E_WORKFLOW_INVALID" ||
    code === "E_VALIDATION"
  ) {
    return new DevChestraError(code, messageOf(error));
  }
  return null;
}

function reasonOf(error: unknown): string | undefined {
  const details = (error as { details?: unknown }).details;
  return isRecord(details) && typeof details.reason === "string" ? details.reason : undefined;
}
