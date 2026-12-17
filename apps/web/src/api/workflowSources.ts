import type {
  AttachWorkflowSourceRequest,
  ProjectWorkflowSourceView,
  RegisterWorkflowSourceRequest,
  UpdateWorkflowSourceBindingRequest,
} from "@devchestra/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./client.js";
import { queryKeys } from "./hooks.js";

export interface WorkflowSourceLabelFields {
  sourceBindingId?: string | null;
  workflowSourceId?: string | null;
  sourceAlias?: string | null;
  sourceKind?: "builtin" | "local-checkout";
  editMode?: "editable" | "read-only";
}

export function isExternalSource(fields: WorkflowSourceLabelFields): boolean {
  if (fields.sourceKind !== undefined) return fields.sourceKind === "local-checkout";
  if (fields.workflowSourceId !== null && fields.workflowSourceId !== undefined) return true;
  return fields.sourceBindingId !== null && fields.sourceBindingId !== undefined;
}

export function sourceKeyFor(fields: WorkflowSourceLabelFields): string {
  if (!isExternalSource(fields)) return "builtin";
  return fields.sourceBindingId ?? "external";
}

export function sourceLabelFor(fields: WorkflowSourceLabelFields): string {
  if (!isExternalSource(fields)) return "Project";
  return fields.sourceAlias ?? fields.sourceBindingId ?? "External source";
}

export function bindingSourceKey(binding: ProjectWorkflowSourceView): string {
  return binding.kind === "builtin" ? "builtin" : binding.bindingId;
}

export function bindingLabel(binding: ProjectWorkflowSourceView): string {
  return binding.kind === "builtin" ? "Project" : (binding.alias ?? binding.bindingId);
}

export function useWorkflowSources(enabled = true) {
  return useQuery({
    queryKey: queryKeys.workflowSources,
    queryFn: ({ signal }) => api.listWorkflowSources({ signal }),
    enabled,
    staleTime: 5_000,
    retry: false,
  });
}

export function useProjectWorkflowSources(projectId: string, enabled = true) {
  return useQuery({
    queryKey: queryKeys.projectWorkflowSources(projectId),
    queryFn: ({ signal }) => api.listProjectWorkflowSources(projectId, { signal }),
    enabled: enabled && projectId !== "",
    staleTime: 5_000,
    retry: false,
  });
}

function invalidateProjectSourceState(
  queryClient: ReturnType<typeof useQueryClient>,
  projectId: string,
): Promise<unknown> {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: queryKeys.projectWorkflowSources(projectId) }),
    queryClient.invalidateQueries({ queryKey: queryKeys.workflows(projectId) }),
    queryClient.invalidateQueries({ queryKey: queryKeys.groups(projectId) }),
    queryClient.invalidateQueries({ queryKey: queryKeys.armedTriggers }),
  ]);
}

export function useRegisterWorkflowSource() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: RegisterWorkflowSourceRequest) => api.registerWorkflowSource(body),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.workflowSources });
    },
  });
}

export function useRelinkWorkflowSource() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ sourceId, path }: { sourceId: string; path: string }) =>
      api.relinkWorkflowSource(sourceId, { path }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["workflow-sources"] });
      void queryClient.invalidateQueries({ queryKey: ["workflows"] });
    },
  });
}

export function useRemoveWorkflowSource() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (sourceId: string) => api.removeWorkflowSource(sourceId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["workflow-sources"] });
    },
  });
}

export function useAttachWorkflowSource(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: AttachWorkflowSourceRequest) => api.attachWorkflowSource(projectId, body),
    onSuccess: () => {
      void invalidateProjectSourceState(queryClient, projectId);
    },
  });
}

export function useUpdateProjectWorkflowSource(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      bindingId,
      patch,
    }: {
      bindingId: string;
      patch: UpdateWorkflowSourceBindingRequest;
    }) => api.updateProjectWorkflowSource(projectId, bindingId, patch),
    onSuccess: () => {
      void invalidateProjectSourceState(queryClient, projectId);
    },
  });
}

export function useDetachWorkflowSource(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (bindingId: string) => api.detachWorkflowSource(projectId, bindingId),
    onSuccess: () => {
      void invalidateProjectSourceState(queryClient, projectId);
      void queryClient.invalidateQueries({ queryKey: queryKeys.runs });
    },
  });
}
