import type {
  ExecutionSettings,
  ExecutionSettingsResponse,
  WebhookIssue,
  WebhookSettings,
  WebhookTriggerStatus,
} from "@devchestra/api";
import { isApiError } from "@devchestra/api";
import { type QueryClient, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, classifyError } from "./client.js";

/** Query keys for webhook triggers and the global settings that govern their queue. */
export const webhookKeys = {
  trigger: (projectId: string, workflowId: string, sourceBindingId?: string) =>
    sourceBindingId === undefined
      ? (["webhook", projectId, workflowId] as const)
      : (["webhook", projectId, sourceBindingId, workflowId] as const),
  executionSettings: ["settings", "execution"] as const,
  webhookSettings: ["settings", "webhooks"] as const,
};

export function invalidateWebhookTrigger(
  queryClient: QueryClient,
  projectId: string,
  workflowId: string,
  sourceBindingId?: string,
): Promise<void> {
  return Promise.all([
    queryClient.invalidateQueries({
      queryKey: webhookKeys.trigger(projectId, workflowId, sourceBindingId),
    }),
    queryClient.invalidateQueries({ queryKey: ["triggers", "armed"] }),
  ]).then(() => undefined);
}

export interface WebhookFailure {
  message: string;
  issues: WebhookIssue[];
}

function issuesFrom(details: unknown): WebhookIssue[] {
  if (typeof details !== "object" || details === null) return [];
  const list = (details as { issues?: unknown }).issues;
  if (!Array.isArray(list)) return [];
  return list.flatMap((entry: unknown) => {
    if (typeof entry !== "object" || entry === null) return [];
    const { code, message } = entry as { code?: unknown; message?: unknown };
    return typeof code === "string" && typeof message === "string" ? [{ code, message }] : [];
  });
}

/** The server message, plus the saved-file issues an E_WORKFLOW_INVALID response carries. */
export function describeWebhookFailure(error: unknown): WebhookFailure {
  return {
    message: classifyError(error).message,
    issues: isApiError(error) ? issuesFrom(error.details) : [],
  };
}

export function useWebhookTrigger(projectId: string, workflowId: string, sourceBindingId?: string) {
  return useQuery({
    queryKey: webhookKeys.trigger(projectId, workflowId, sourceBindingId),
    queryFn: ({ signal }) =>
      sourceBindingId === undefined
        ? api.getWebhookTrigger(projectId, workflowId, { signal })
        : api.getWebhookTrigger(projectId, workflowId, { signal, sourceBindingId }),
    enabled: projectId !== "" && workflowId !== "",
    staleTime: 5_000,
    retry: false,
  });
}

/**
 * Every trigger mutation writes its status straight into the cache, then
 * invalidates the query on settle, so a failed refresh (which records
 * refreshError on the server) shows up too.
 */
export function useArmWebhookTrigger(
  projectId: string,
  workflowId: string,
  sourceBindingId?: string,
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () =>
      sourceBindingId === undefined
        ? api.armWebhookTrigger(projectId, workflowId)
        : api.armWebhookTrigger(projectId, workflowId, { sourceBindingId }),
    onSuccess: (response) => {
      queryClient.setQueryData(
        webhookKeys.trigger(projectId, workflowId, sourceBindingId),
        response.status,
      );
    },
    onSettled: () => {
      void invalidateWebhookTrigger(queryClient, projectId, workflowId, sourceBindingId);
    },
  });
}

export function useDisarmWebhookTrigger(
  projectId: string,
  workflowId: string,
  sourceBindingId?: string,
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () =>
      sourceBindingId === undefined
        ? api.disarmWebhookTrigger(projectId, workflowId)
        : api.disarmWebhookTrigger(projectId, workflowId, { sourceBindingId }),
    onSuccess: (status: WebhookTriggerStatus) => {
      queryClient.setQueryData(webhookKeys.trigger(projectId, workflowId, sourceBindingId), status);
    },
    onSettled: () => {
      void invalidateWebhookTrigger(queryClient, projectId, workflowId, sourceBindingId);
    },
  });
}

export function useRotateWebhookTrigger(
  projectId: string,
  workflowId: string,
  sourceBindingId?: string,
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () =>
      sourceBindingId === undefined
        ? api.rotateWebhookTrigger(projectId, workflowId)
        : api.rotateWebhookTrigger(projectId, workflowId, { sourceBindingId }),
    onSuccess: (response) => {
      queryClient.setQueryData(
        webhookKeys.trigger(projectId, workflowId, sourceBindingId),
        response.status,
      );
    },
    onSettled: () => {
      void invalidateWebhookTrigger(queryClient, projectId, workflowId, sourceBindingId);
    },
  });
}

export function useRefreshWebhookTrigger(
  projectId: string,
  workflowId: string,
  sourceBindingId?: string,
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () =>
      sourceBindingId === undefined
        ? api.refreshWebhookTrigger(projectId, workflowId)
        : api.refreshWebhookTrigger(projectId, workflowId, { sourceBindingId }),
    onSuccess: (status: WebhookTriggerStatus) => {
      queryClient.setQueryData(webhookKeys.trigger(projectId, workflowId, sourceBindingId), status);
    },
    onSettled: () => {
      void invalidateWebhookTrigger(queryClient, projectId, workflowId, sourceBindingId);
    },
  });
}

export function useExecutionSettings() {
  return useQuery({
    queryKey: webhookKeys.executionSettings,
    queryFn: ({ signal }) => api.getExecutionSettings({ signal }),
    staleTime: 30_000,
    retry: false,
  });
}

export function useSaveExecutionSettings() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (settings: ExecutionSettings) => api.saveExecutionSettings(settings),
    onSuccess: (response: ExecutionSettingsResponse) => {
      queryClient.setQueryData(webhookKeys.executionSettings, response);
    },
  });
}

export function useWebhookSettings() {
  return useQuery({
    queryKey: webhookKeys.webhookSettings,
    queryFn: ({ signal }) => api.getWebhookSettings({ signal }),
    staleTime: 30_000,
    retry: false,
  });
}

export function useSaveWebhookSettings() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (settings: WebhookSettings) => api.saveWebhookSettings(settings),
    onSuccess: (saved: WebhookSettings) => {
      queryClient.setQueryData(webhookKeys.webhookSettings, saved);
    },
  });
}
