import { pollOutcomeSchema, pollTriggerStateSchema } from "./poll-dto.js";
import { webhookTriggerStateSchema } from "./webhook-dto.js";
import { z } from "./zod.js";

const strict = z.strictObject;

// ---------------------------------------------------------------------------
// Armed triggers overview (across all projects)
// ---------------------------------------------------------------------------

export const pollProbeTypeSchema = z.enum(["shell", "agent"]);
export type PollProbeType = z.infer<typeof pollProbeTypeSchema>;

export const armedPollTriggerItemSchema = strict({
  kind: z.literal("polling"),
  projectId: z.string(),
  projectName: z.string(),
  /** External source binding; null/absent = built-in source. */
  sourceBindingId: z.string().nullable().optional(),
  workflowId: z.string(),
  workflowName: z.string(),
  armedRevision: z.string().nullable().optional(),
  bundleDigest: z.string().nullable().optional(),
  executionRevision: z.string().nullable().optional(),
  /** Whether the armed start-node poller uses a shell command or an agent probe. */
  probeType: pollProbeTypeSchema.nullable(),
  state: pollTriggerStateSchema,
  intervalSeconds: z.number().int().nullable(),
  armedAt: z.number().nullable(),
  nextDueAt: z.number().nullable(),
  lastTickAt: z.number().nullable(),
  lastOutcome: pollOutcomeSchema.nullable(),
  lastRunId: z.string().nullable(),
  consecutiveFailures: z.number().int(),
  lastError: z.string().nullable(),
  refreshError: z.string().nullable(),
});
export type ArmedPollTriggerItem = z.infer<typeof armedPollTriggerItemSchema>;

export const armedWebhookTriggerItemSchema = strict({
  kind: z.literal("webhook"),
  projectId: z.string(),
  projectName: z.string(),
  /** External source binding; null/absent = built-in source. */
  sourceBindingId: z.string().nullable().optional(),
  workflowId: z.string(),
  workflowName: z.string(),
  armedRevision: z.string().nullable().optional(),
  bundleDigest: z.string().nullable().optional(),
  executionRevision: z.string().nullable().optional(),
  hookId: z.string(),
  url: z.string().nullable(),
  state: webhookTriggerStateSchema,
  armedAt: z.number().nullable(),
  lastDeliveryAt: z.number().nullable(),
  refreshError: z.string().nullable(),
});
export type ArmedWebhookTriggerItem = z.infer<typeof armedWebhookTriggerItemSchema>;

export const armedTriggersResponseSchema = strict({
  polling: z.array(armedPollTriggerItemSchema),
  webhooks: z.array(armedWebhookTriggerItemSchema),
});
export type ArmedTriggersResponse = z.infer<typeof armedTriggersResponseSchema>;
