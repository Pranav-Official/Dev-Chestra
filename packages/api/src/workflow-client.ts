import type { ApiRequestOptions } from "./client.js";
import { ApiClientBase } from "./client.js";
import { IDEMPOTENCY_HEADER, IF_MATCH_HEADER } from "./constants.js";
import {
  type DecisionProvidersResponse,
  type DecisionTestRequest,
  type DecisionTestResult,
  decisionProvidersResponseSchema,
  decisionTestRequestSchema,
  decisionTestResultSchema,
} from "./decision-dto.js";
import { type StartRunResponse, startRunResponseSchema } from "./dto.js";
import {
  type GateTestRequest,
  type GateTestResult,
  gateTestRequestSchema,
  gateTestResultSchema,
} from "./gate-dto.js";
import {
  type PollArmRequest,
  type PollProbeResult,
  type PollTriggerStatus,
  pollArmRequestSchema,
  pollProbeResultSchema,
  pollTriggerStatusSchema,
} from "./poll-dto.js";
import { etagSchema, quoteEtag } from "./primitives.js";
import {
  type EffectiveSettingsResponse,
  effectiveSettingsResponseSchema,
  type SettingsDocument,
  type SettingsResponse,
  type SettingsScopeValue,
  settingsDocumentSchema,
  settingsResponseSchema,
} from "./settings-dto.js";
import {
  type ExecutionSettings,
  type ExecutionSettingsResponse,
  executionSettingsResponseSchema,
  executionSettingsSchema,
  type WebhookSettings,
  type WebhookTriggerResponse,
  type WebhookTriggerStatus,
  webhookSettingsSchema,
  webhookTriggerResponseSchema,
  webhookTriggerStatusSchema,
} from "./webhook-dto.js";
import {
  type CreateWorkflowRequest,
  createWorkflowRequestSchema,
  type ForeachItemsResponse,
  foreachItemsResponseSchema,
  type RunChildrenResponse,
  runChildrenResponseSchema,
  type SaveWorkflowRequest,
  type StartWorkflowRunRequest,
  saveWorkflowRequestSchema,
  startWorkflowRunRequestSchema,
  type ValidateWorkflowRequest,
  type ValidateWorkflowResponse,
  validateWorkflowRequestSchema,
  validateWorkflowResponseSchema,
  type WorkflowDocumentResponse,
  type WorkflowListQuery,
  type WorkflowListResponse,
  workflowDocumentResponseSchema,
  workflowListResponseSchema,
} from "./workflow-dto.js";
import {
  type WorkflowGroupsDocument,
  type WorkflowGroupsResponse,
  workflowGroupsDocumentSchema,
  workflowGroupsResponseSchema,
} from "./workflow-groups.js";
import {
  type AttachWorkflowSourceRequest,
  attachWorkflowSourceRequestSchema,
  type ProjectWorkflowSourceListResponse,
  type ProjectWorkflowSourceView,
  projectWorkflowSourceListResponseSchema,
  projectWorkflowSourceViewSchema,
  type RegisterWorkflowSourceRequest,
  type RelinkWorkflowSourceRequest,
  registerWorkflowSourceRequestSchema,
  relinkWorkflowSourceRequestSchema,
  type UpdateWorkflowSourceBindingRequest,
  updateWorkflowSourceBindingRequestSchema,
  type WorkflowSourceListResponse,
  type WorkflowSourceView,
  workflowSourceListResponseSchema,
  workflowSourceViewSchema,
} from "./workflow-source-dto.js";

export interface WorkflowSourceOptions extends ApiRequestOptions {
  /** Explicit source selector (?sourceBindingId=); omitted = built-in source. */
  sourceBindingId?: string;
}

export interface StartWorkflowOptions extends WorkflowSourceOptions {
  /** Optional durable idempotency key; replay returns duplicate: true. */
  idempotencyKey?: string;
}

/**
 * Workflow CRUD and run-start methods, split from the base client to keep every
 * source file small. The base owns transport, auth, CSRF and ETag header rules.
 */
export class ApiClient extends ApiClientBase {
  getSettings(
    projectId: string,
    scope: SettingsScopeValue,
    options: ApiRequestOptions = {},
  ): Promise<SettingsResponse> {
    return this.request(
      "GET",
      ["projects", projectId, "settings", scope],
      settingsResponseSchema,
      this.req(options),
    );
  }

  saveSettings(
    projectId: string,
    scope: SettingsScopeValue,
    document: SettingsDocument,
    ifMatch: string,
  ): Promise<SettingsResponse> {
    return this.request(
      "PUT",
      ["projects", projectId, "settings", scope],
      settingsResponseSchema,
      this.req(
        {},
        {
          body: settingsDocumentSchema.parse(document),
          mutation: true,
          extraHeaders: { [IF_MATCH_HEADER]: quoteEtag(etagSchema.parse(ifMatch)) },
        },
      ),
    );
  }

  getEffectiveSettings(
    projectId: string,
    options: ApiRequestOptions = {},
  ): Promise<EffectiveSettingsResponse> {
    return this.request(
      "GET",
      ["projects", projectId, "settings", "effective"],
      effectiveSettingsResponseSchema,
      this.req(options),
    );
  }

  getWorkflowGroups(
    projectId: string,
    options: ApiRequestOptions = {},
  ): Promise<WorkflowGroupsResponse> {
    return this.request(
      "GET",
      ["projects", projectId, "workflow-groups"],
      workflowGroupsResponseSchema,
      this.req(options),
    );
  }

  saveWorkflowGroups(
    projectId: string,
    document: WorkflowGroupsDocument,
    ifMatch: string,
  ): Promise<WorkflowGroupsResponse> {
    return this.request(
      "PUT",
      ["projects", projectId, "workflow-groups"],
      workflowGroupsResponseSchema,
      this.req(
        {},
        {
          body: workflowGroupsDocumentSchema.parse(document),
          mutation: true,
          extraHeaders: { [IF_MATCH_HEADER]: quoteEtag(etagSchema.parse(ifMatch)) },
        },
      ),
    );
  }

  listWorkflows(
    projectId: string,
    query: WorkflowListQuery = {},
    options: WorkflowSourceOptions = {},
  ): Promise<WorkflowListResponse> {
    return this.request(
      "GET",
      ["projects", projectId, "workflows"],
      workflowListResponseSchema,
      this.req(options, {
        query: {
          cursor: query.cursor,
          limit: query.limit,
          sourceBindingId: options.sourceBindingId ?? query.sourceBindingId,
        },
      }),
    );
  }

  async createWorkflow(
    projectId: string,
    body: CreateWorkflowRequest,
    options: WorkflowSourceOptions = {},
  ): Promise<WorkflowDocumentResponse> {
    const parsed = createWorkflowRequestSchema.parse(body);
    return this.request(
      "POST",
      ["projects", projectId, "workflows"],
      workflowDocumentResponseSchema,
      this.req(options, {
        body: parsed,
        mutation: true,
        query: { sourceBindingId: options.sourceBindingId },
      }),
    );
  }

  getWorkflow(
    projectId: string,
    workflowId: string,
    options: WorkflowSourceOptions = {},
  ): Promise<WorkflowDocumentResponse> {
    return this.request(
      "GET",
      ["projects", projectId, "workflows", workflowId],
      workflowDocumentResponseSchema,
      this.req(options, { query: { sourceBindingId: options.sourceBindingId } }),
    );
  }

  async saveWorkflow(
    projectId: string,
    workflowId: string,
    body: SaveWorkflowRequest,
    ifMatch: string,
    options: WorkflowSourceOptions = {},
  ): Promise<WorkflowDocumentResponse> {
    const parsed = saveWorkflowRequestSchema.parse(body);
    const header = quoteEtag(etagSchema.parse(ifMatch));
    return this.request(
      "PUT",
      ["projects", projectId, "workflows", workflowId],
      workflowDocumentResponseSchema,
      this.req(options, {
        body: parsed,
        mutation: true,
        extraHeaders: { [IF_MATCH_HEADER]: header },
        query: { sourceBindingId: options.sourceBindingId },
      }),
    );
  }

  async deleteWorkflow(
    projectId: string,
    workflowId: string,
    ifMatch: string,
    options: WorkflowSourceOptions = {},
  ): Promise<void> {
    const header = quoteEtag(etagSchema.parse(ifMatch));
    await this.requestEmpty(
      "DELETE",
      ["projects", projectId, "workflows", workflowId],
      this.req(options, {
        mutation: true,
        extraHeaders: { [IF_MATCH_HEADER]: header },
        query: { sourceBindingId: options.sourceBindingId },
      }),
    );
  }

  async validateWorkflow(
    projectId: string,
    workflowId: string,
    body: ValidateWorkflowRequest,
    options: WorkflowSourceOptions = {},
  ): Promise<ValidateWorkflowResponse> {
    const parsed = validateWorkflowRequestSchema.parse(body);
    return this.request(
      "POST",
      ["projects", projectId, "workflows", workflowId, "validate"],
      validateWorkflowResponseSchema,
      this.req(options, {
        body: parsed,
        mutation: true,
        query: { sourceBindingId: options.sourceBindingId },
      }),
    );
  }

  async startWorkflowRun(
    projectId: string,
    workflowId: string,
    body: StartWorkflowRunRequest,
    options: StartWorkflowOptions = {},
  ): Promise<StartRunResponse> {
    const parsed = startWorkflowRunRequestSchema.parse(body);
    const extraHeaders =
      options.idempotencyKey === undefined
        ? undefined
        : { [IDEMPOTENCY_HEADER]: options.idempotencyKey };
    return this.request(
      "POST",
      ["projects", projectId, "workflows", workflowId, "runs"],
      startRunResponseSchema,
      this.req(options, {
        body: parsed,
        mutation: true,
        extraHeaders,
        query: { sourceBindingId: options.sourceBindingId },
      }),
    );
  }

  // --- Workflow sources (registry) ---

  async registerWorkflowSource(
    body: RegisterWorkflowSourceRequest,
    options: ApiRequestOptions = {},
  ): Promise<WorkflowSourceView> {
    const parsed = registerWorkflowSourceRequestSchema.parse(body);
    return this.request(
      "POST",
      ["workflow-sources"],
      workflowSourceViewSchema,
      this.req(options, { body: parsed, mutation: true }),
    );
  }

  listWorkflowSources(options: ApiRequestOptions = {}): Promise<WorkflowSourceListResponse> {
    return this.request(
      "GET",
      ["workflow-sources"],
      workflowSourceListResponseSchema,
      this.req(options),
    );
  }

  getWorkflowSource(
    sourceId: string,
    options: ApiRequestOptions = {},
  ): Promise<WorkflowSourceView> {
    return this.request(
      "GET",
      ["workflow-sources", sourceId],
      workflowSourceViewSchema,
      this.req(options),
    );
  }

  async relinkWorkflowSource(
    sourceId: string,
    body: RelinkWorkflowSourceRequest,
    options: ApiRequestOptions = {},
  ): Promise<WorkflowSourceView> {
    const parsed = relinkWorkflowSourceRequestSchema.parse(body);
    return this.request(
      "PUT",
      ["workflow-sources", sourceId, "relink"],
      workflowSourceViewSchema,
      this.req(options, { body: parsed, mutation: true }),
    );
  }

  async removeWorkflowSource(sourceId: string, options: ApiRequestOptions = {}): Promise<void> {
    await this.requestEmpty(
      "DELETE",
      ["workflow-sources", sourceId],
      this.req(options, { mutation: true }),
    );
  }

  listProjectWorkflowSources(
    projectId: string,
    options: ApiRequestOptions = {},
  ): Promise<ProjectWorkflowSourceListResponse> {
    return this.request(
      "GET",
      ["projects", projectId, "workflow-sources"],
      projectWorkflowSourceListResponseSchema,
      this.req(options),
    );
  }

  async attachWorkflowSource(
    projectId: string,
    body: AttachWorkflowSourceRequest,
    options: ApiRequestOptions = {},
  ): Promise<ProjectWorkflowSourceView> {
    const parsed = attachWorkflowSourceRequestSchema.parse(body);
    return this.request(
      "POST",
      ["projects", projectId, "workflow-sources"],
      projectWorkflowSourceViewSchema,
      this.req(options, { body: parsed, mutation: true }),
    );
  }

  getProjectWorkflowSource(
    projectId: string,
    bindingId: string,
    options: ApiRequestOptions = {},
  ): Promise<ProjectWorkflowSourceView> {
    return this.request(
      "GET",
      ["projects", projectId, "workflow-sources", bindingId],
      projectWorkflowSourceViewSchema,
      this.req(options),
    );
  }

  async updateProjectWorkflowSource(
    projectId: string,
    bindingId: string,
    body: UpdateWorkflowSourceBindingRequest,
    options: ApiRequestOptions = {},
  ): Promise<ProjectWorkflowSourceView> {
    const parsed = updateWorkflowSourceBindingRequestSchema.parse(body);
    return this.request(
      "PATCH",
      ["projects", projectId, "workflow-sources", bindingId],
      projectWorkflowSourceViewSchema,
      this.req(options, { body: parsed, mutation: true }),
    );
  }

  async detachWorkflowSource(
    projectId: string,
    bindingId: string,
    options: ApiRequestOptions = {},
  ): Promise<void> {
    await this.requestEmpty(
      "DELETE",
      ["projects", projectId, "workflow-sources", bindingId],
      this.req(options, { mutation: true }),
    );
  }

  /** Parent-child provenance (refs only, paginated, no hydration). */
  listRunChildren(
    runId: string,
    query: { cursor?: string; limit?: number } = {},
    options: ApiRequestOptions = {},
  ): Promise<RunChildrenResponse> {
    return this.request(
      "GET",
      ["runs", runId, "children"],
      runChildrenResponseSchema,
      this.req(options, { query }),
    );
  }

  /** Foreach per-item refs (paginated, no hydration). */
  listForeachItems(
    runId: string,
    sourceId: string,
    query: { cursor?: string; limit?: number } = {},
    options: ApiRequestOptions = {},
  ): Promise<ForeachItemsResponse> {
    return this.request(
      "GET",
      ["runs", runId, "foreach", sourceId, "items"],
      foreachItemsResponseSchema,
      this.req(options, { query }),
    );
  }

  /** Stateless gate preview; never creates a run or touches the workflow file. */
  async testGate(
    projectId: string,
    body: GateTestRequest,
    options: ApiRequestOptions = {},
  ): Promise<GateTestResult> {
    const parsed = gateTestRequestSchema.parse(body);
    return this.request(
      "POST",
      ["projects", projectId, "gates", "test"],
      gateTestResultSchema,
      this.req(options, { body: parsed, mutation: true }),
    );
  }

  /** Fixed decision-model provider presets with secret-name-only readiness. */
  listDecisionProviders(options: ApiRequestOptions = {}): Promise<DecisionProvidersResponse> {
    return this.request(
      "GET",
      ["decision-providers"],
      decisionProvidersResponseSchema,
      this.req(options),
    );
  }

  /** Live decision-model probe; costs tokens. Never creates a run. */
  async testDecision(
    projectId: string,
    body: DecisionTestRequest,
    options: ApiRequestOptions = {},
  ): Promise<DecisionTestResult> {
    const parsed = decisionTestRequestSchema.parse(body);
    return this.request(
      "POST",
      ["projects", projectId, "decisions", "test"],
      decisionTestResultSchema,
      this.req(options, { body: parsed, mutation: true }),
    );
  }

  async getPollTrigger(
    projectId: string,
    workflowId: string,
    options: WorkflowSourceOptions = {},
  ): Promise<PollTriggerStatus> {
    return this.request(
      "GET",
      ["projects", projectId, "workflows", workflowId, "polling"],
      pollTriggerStatusSchema,
      this.req(options, {
        query: { sourceBindingId: options.sourceBindingId },
      }),
    );
  }

  async armPollTrigger(
    projectId: string,
    workflowId: string,
    body: PollArmRequest,
    options: WorkflowSourceOptions = {},
  ): Promise<PollTriggerStatus> {
    const parsed = pollArmRequestSchema.parse(body);
    return this.request(
      "POST",
      ["projects", projectId, "workflows", workflowId, "polling", "arm"],
      pollTriggerStatusSchema,
      this.req(options, {
        body: parsed,
        mutation: true,
        query: { sourceBindingId: options.sourceBindingId },
      }),
    );
  }

  async disarmPollTrigger(
    projectId: string,
    workflowId: string,
    options: WorkflowSourceOptions = {},
  ): Promise<PollTriggerStatus> {
    return this.request(
      "POST",
      ["projects", projectId, "workflows", workflowId, "polling", "disarm"],
      pollTriggerStatusSchema,
      this.req(options, {
        mutation: true,
        query: { sourceBindingId: options.sourceBindingId },
      }),
    );
  }

  async refreshPollTrigger(
    projectId: string,
    workflowId: string,
    options: WorkflowSourceOptions = {},
  ): Promise<PollTriggerStatus> {
    return this.request(
      "POST",
      ["projects", projectId, "workflows", workflowId, "polling", "refresh"],
      pollTriggerStatusSchema,
      this.req(options, {
        mutation: true,
        query: { sourceBindingId: options.sourceBindingId },
      }),
    );
  }

  async probePollTrigger(
    projectId: string,
    workflowId: string,
    options: WorkflowSourceOptions = {},
  ): Promise<PollProbeResult> {
    return this.request(
      "POST",
      ["projects", projectId, "workflows", workflowId, "polling", "probe-now"],
      pollProbeResultSchema,
      this.req(options, {
        mutation: true,
        query: { sourceBindingId: options.sourceBindingId },
      }),
    );
  }

  async getWebhookTrigger(
    projectId: string,
    workflowId: string,
    options: WorkflowSourceOptions = {},
  ): Promise<WebhookTriggerStatus> {
    return this.request(
      "GET",
      ["projects", projectId, "workflows", workflowId, "webhook"],
      webhookTriggerStatusSchema,
      this.req(options, {
        query: { sourceBindingId: options.sourceBindingId },
      }),
    );
  }

  async armWebhookTrigger(
    projectId: string,
    workflowId: string,
    options: WorkflowSourceOptions = {},
  ): Promise<WebhookTriggerResponse> {
    return this.request(
      "POST",
      ["projects", projectId, "workflows", workflowId, "webhook", "arm"],
      webhookTriggerResponseSchema,
      this.req(options, {
        mutation: true,
        query: { sourceBindingId: options.sourceBindingId },
      }),
    );
  }

  async disarmWebhookTrigger(
    projectId: string,
    workflowId: string,
    options: WorkflowSourceOptions = {},
  ): Promise<WebhookTriggerStatus> {
    return this.request(
      "POST",
      ["projects", projectId, "workflows", workflowId, "webhook", "disarm"],
      webhookTriggerStatusSchema,
      this.req(options, {
        mutation: true,
        query: { sourceBindingId: options.sourceBindingId },
      }),
    );
  }

  async rotateWebhookTrigger(
    projectId: string,
    workflowId: string,
    options: WorkflowSourceOptions = {},
  ): Promise<WebhookTriggerResponse> {
    return this.request(
      "POST",
      ["projects", projectId, "workflows", workflowId, "webhook", "rotate"],
      webhookTriggerResponseSchema,
      this.req(options, {
        mutation: true,
        query: { sourceBindingId: options.sourceBindingId },
      }),
    );
  }

  async refreshWebhookTrigger(
    projectId: string,
    workflowId: string,
    options: WorkflowSourceOptions = {},
  ): Promise<WebhookTriggerStatus> {
    return this.request(
      "POST",
      ["projects", projectId, "workflows", workflowId, "webhook", "refresh"],
      webhookTriggerStatusSchema,
      this.req(options, {
        mutation: true,
        query: { sourceBindingId: options.sourceBindingId },
      }),
    );
  }

  async getExecutionSettings(options: ApiRequestOptions = {}): Promise<ExecutionSettingsResponse> {
    return this.request(
      "GET",
      ["settings", "execution"],
      executionSettingsResponseSchema,
      this.req(options),
    );
  }

  async saveExecutionSettings(
    body: ExecutionSettings,
    options: ApiRequestOptions = {},
  ): Promise<ExecutionSettingsResponse> {
    const parsed = executionSettingsSchema.parse(body);
    return this.request(
      "PUT",
      ["settings", "execution"],
      executionSettingsResponseSchema,
      this.req(options, { body: parsed, mutation: true }),
    );
  }

  async getWebhookSettings(options: ApiRequestOptions = {}): Promise<WebhookSettings> {
    return this.request("GET", ["settings", "webhooks"], webhookSettingsSchema, this.req(options));
  }

  async saveWebhookSettings(
    body: WebhookSettings,
    options: ApiRequestOptions = {},
  ): Promise<WebhookSettings> {
    const parsed = webhookSettingsSchema.parse(body);
    return this.request(
      "PUT",
      ["settings", "webhooks"],
      webhookSettingsSchema,
      this.req(options, { body: parsed, mutation: true }),
    );
  }
}
