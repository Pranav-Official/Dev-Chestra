import type { WorkflowListItem } from "@devchestra/api";
import { workflowGroupKey } from "@devchestra/core";
import { useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  Copy,
  Download,
  FilePlus2,
  Info,
  Link2,
  MoreHorizontal,
  Trash2,
  Upload,
  Workflow,
} from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { classifyError } from "../api/client.js";
import { queryKeys, useBootstrap, useProjectWorkflows, useWorkflowGroups } from "../api/hooks.js";
import { isExternalSource, sourceKeyFor, sourceLabelFor } from "../api/workflowSources.js";
import { describeWorkflowError, isConflictError, workflowApi } from "../editor/api/workflowApi.js";
import { ConfirmDialog } from "../editor/controls/ConfirmDialog.js";
import {
  CreateWorkflowDialog,
  type CreateWorkflowDialogMode,
} from "../editor/controls/CreateWorkflowDialog.js";
import { RelinkProjectDialog } from "../editor/controls/RelinkProjectDialog.js";
import { downloadWorkflowJson, nextDuplicateWorkflowId } from "../editor/utils/exportWorkflow.js";
import { Topbar } from "../shell/Topbar.js";
import { formatTime } from "../ui/format.js";
import { ProjectHeader } from "../ui/ProjectHeader.js";
import { AuthState, EmptyState, LoadingState, NetworkError, NotFoundState } from "../ui/states.js";
import { GroupControls, GroupSelect } from "../workflows/GroupControls.js";
import "../styles/workflow-library-source.css";

function ValidationStatus({ item }: { item: WorkflowListItem }) {
  const summary = item.validationSummary;
  if (summary === undefined) {
    return <span className="pill">Not checked</span>;
  }
  if (summary.ok && summary.warnings === 0) {
    return (
      <span className="pill green">
        <CheckCircle2 size={12} aria-hidden="true" /> Valid
      </span>
    );
  }
  if (!summary.ok) {
    return (
      <span className="pill red">
        <AlertTriangle size={12} aria-hidden="true" />
        {summary.errors} {summary.errors === 1 ? "error" : "errors"}
      </span>
    );
  }
  return (
    <span className="pill amber">
      <AlertTriangle size={12} aria-hidden="true" />
      {summary.warnings} {summary.warnings === 1 ? "warning" : "warnings"}
    </span>
  );
}

export function WorkflowsPage() {
  const { pid = "" } = useParams();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const queryClient = useQueryClient();
  const bootstrap = useBootstrap();
  const project = bootstrap.data?.projects.find((item) => item.id === pid);
  const canQuery = project !== undefined && !project.missing;
  const workflows = useProjectWorkflows(pid, canQuery);
  const groups = useWorkflowGroups(pid, canQuery);
  const [createOpen, setCreateOpen] = useState(false);
  const [createMode, setCreateMode] = useState<CreateWorkflowDialogMode>("gallery");
  const [sourceFilter, setSourceFilter] = useState("all");
  const [relinkOpen, setRelinkOpen] = useState(false);
  const [deleting, setDeleting] = useState<WorkflowListItem | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deletePending, setDeletePending] = useState(false);
  const [rowActionBusy, setRowActionBusy] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<{ kind: "info" | "error"; text: string } | null>(
    null,
  );

  const openCreateDialog = (mode: CreateWorkflowDialogMode): void => {
    setCreateMode(mode);
    setCreateOpen(true);
  };

  useEffect(() => {
    if (!canQuery) return;
    const action = searchParams.get("create");
    if (action === "gallery" || action === "import") {
      setCreateMode(action);
      setCreateOpen(true);
      const next = new URLSearchParams(searchParams);
      next.delete("create");
      setSearchParams(next, { replace: true });
    }
  }, [canQuery, searchParams, setSearchParams]);

  const crumbs = [
    { label: "Projects", to: "/" },
    { label: project?.name ?? pid },
    { label: "Workflows" },
  ];
  const actions = (
    <>
      <button
        type="button"
        className="btn sm ghost"
        onClick={() => openCreateDialog("import")}
        disabled={!canQuery}
        data-testid="import-workflow-btn"
      >
        <Upload size={14} aria-hidden="true" />
        Import JSON
      </button>
      <button
        type="button"
        className="btn sm primary"
        onClick={() => openCreateDialog("gallery")}
        disabled={!canQuery}
      >
        <FilePlus2 size={14} aria-hidden="true" />
        New workflow
      </button>
    </>
  );

  if (bootstrap.isPending) {
    return (
      <>
        <Topbar crumbs={crumbs} />
        <div className="content">
          <LoadingState label="Loading project workflows…" />
        </div>
      </>
    );
  }
  const failure = bootstrap.error ? classifyError(bootstrap.error) : null;
  if (failure?.kind === "auth") {
    return (
      <>
        <Topbar crumbs={crumbs} />
        <div className="content">
          <AuthState />
        </div>
      </>
    );
  }
  if (failure) {
    return (
      <>
        <Topbar crumbs={crumbs} />
        <div className="content">
          <NetworkError message={failure.message} onRetry={() => void bootstrap.refetch()} />
        </div>
      </>
    );
  }
  if (project === undefined) {
    return (
      <>
        <Topbar crumbs={crumbs} />
        <div className="content">
          <NotFoundState
            title="Project not found"
            message={`No registered project has the id "${pid}".`}
            backTo="/"
            backLabel="Back to projects"
          />
        </div>
      </>
    );
  }

  const refetchList = (): void => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.workflows(pid) });
  };

  const sourceOptions = new Map<string, string>();
  for (const item of workflows.data?.items ?? []) {
    const key = sourceKeyFor(item);
    if (!sourceOptions.has(key)) sourceOptions.set(key, sourceLabelFor(item));
  }
  const visibleItems =
    sourceFilter === "all"
      ? (workflows.data?.items ?? [])
      : (workflows.data?.items ?? []).filter((item) => sourceKeyFor(item) === sourceFilter);

  const sourceOf = (item: WorkflowListItem): string | undefined =>
    isExternalSource(item) ? (item.sourceBindingId ?? undefined) : undefined;

  const groupKeyOf = (item: WorkflowListItem): string =>
    workflowGroupKey({
      sourceBindingId: isExternalSource(item) ? (item.sourceBindingId ?? null) : null,
      workflowId: item.id,
    });

  const editorPathOf = (item: WorkflowListItem): string => {
    const source = sourceOf(item);
    return source === undefined
      ? `/p/${pid}/w/${item.id}`
      : `/p/${pid}/w/${item.id}?sourceBindingId=${encodeURIComponent(source)}`;
  };

  const duplicateWorkflow = async (item: WorkflowListItem): Promise<void> => {
    setRowActionBusy(item.id);
    setActionNotice(null);
    try {
      const sourceId = sourceOf(item);
      const source =
        sourceId === undefined
          ? await workflowApi.get(pid, item.id)
          : await workflowApi.get(pid, item.id, { sourceBindingId: sourceId });
      const itemSourceKey = sourceKeyFor(item);
      const existingIds = new Set(
        (workflows.data?.items ?? [])
          .filter((entry) => sourceKeyFor(entry) === itemSourceKey)
          .map((entry) => entry.id),
      );
      const nextId = nextDuplicateWorkflowId(item.id, existingIds);
      const nextName = `${source.workflow.name} (Copy)`.slice(0, 200);
      const input = {
        id: nextId,
        name: nextName,
        workflow: {
          ...source.workflow,
          id: nextId,
          name: nextName,
        },
      };
      const created =
        sourceId === undefined
          ? await workflowApi.create(pid, input)
          : await workflowApi.create(pid, input, { sourceBindingId: sourceId });
      refetchList();
      setActionNotice({
        kind: "info",
        text: `Duplicated "${item.name}" as "${created.workflow.name}" (${created.workflow.id}).`,
      });
    } catch (error) {
      setActionNotice({ kind: "error", text: describeWorkflowError(error) });
    } finally {
      setRowActionBusy(null);
    }
  };

  const exportWorkflow = async (item: WorkflowListItem): Promise<void> => {
    setRowActionBusy(item.id);
    setActionNotice(null);
    try {
      const sourceId = sourceOf(item);
      const doc =
        sourceId === undefined
          ? await workflowApi.get(pid, item.id)
          : await workflowApi.get(pid, item.id, { sourceBindingId: sourceId });
      downloadWorkflowJson(doc.workflow);
      setActionNotice({ kind: "info", text: `Exported ${doc.workflow.id}.json.` });
    } catch (error) {
      setActionNotice({ kind: "error", text: describeWorkflowError(error) });
    } finally {
      setRowActionBusy(null);
    }
  };

  const confirmDelete = async (): Promise<void> => {
    if (deleting === null) return;
    setDeletePending(true);
    setDeleteError(null);
    try {
      const sourceId = sourceOf(deleting);
      if (sourceId === undefined) {
        await workflowApi.remove(pid, deleting.id, deleting.etag);
      } else {
        await workflowApi.remove(pid, deleting.id, deleting.etag, { sourceBindingId: sourceId });
      }
      setDeleting(null);
      refetchList();
      void queryClient.invalidateQueries({ queryKey: queryKeys.groups(pid) });
    } catch (error) {
      if (isConflictError(error)) {
        setDeleteError(
          "This workflow changed on disk after the list was loaded. Reload the list before deleting.",
        );
        refetchList();
      } else {
        setDeleteError(describeWorkflowError(error));
      }
    } finally {
      setDeletePending(false);
    }
  };

  return (
    <>
      <Topbar crumbs={crumbs} actions={actions} />
      <div className="content" data-testid="workflows-page">
        <div className="page">
          <ProjectHeader project={project} section="workflows" />

          {project.missing ? (
            <div className="banner amber" role="status" data-testid="missing-project-banner">
              <AlertTriangle size={16} aria-hidden="true" />
              <span>
                <b>{project.name}</b> is registered, but its folder is missing. Workflow files
                cannot be listed until the project is relinked. Run history stays attached.
              </span>
              <span className="sp" />
              <button type="button" className="btn sm" onClick={() => setRelinkOpen(true)}>
                <Link2 size={13} aria-hidden="true" />
                Relink folder
              </button>
            </div>
          ) : null}

          {actionNotice !== null ? (
            <div
              className={`banner ${actionNotice.kind === "error" ? "red" : "blue"}`}
              role={actionNotice.kind === "error" ? "alert" : "status"}
              data-testid="workflow-action-notice"
              style={{ marginBottom: 14, borderRadius: "var(--radius)" }}
            >
              {actionNotice.kind === "error" ? (
                <AlertTriangle size={15} aria-hidden="true" />
              ) : (
                <Info size={15} aria-hidden="true" />
              )}
              <span>{actionNotice.text}</span>
              <span className="sp" />
              <button type="button" className="btn sm ghost" onClick={() => setActionNotice(null)}>
                Dismiss
              </button>
            </div>
          ) : null}

          {!project.missing ? (
            <>
              {groups.data ? (
                <div className="workflow-toolbar">
                  <div>
                    <h2>Workflow library</h2>
                    <p>Organize the workflows in this project.</p>
                  </div>
                  <span className="sp" />
                  {sourceOptions.size > 0 ? (
                    <label className="workflow-source-filter">
                      <span className="faint">Source</span>
                      <select
                        className="input"
                        value={sourceFilter}
                        aria-label="Filter by workflow source"
                        onChange={(event) => setSourceFilter(event.target.value)}
                      >
                        <option value="all">All sources</option>
                        {[...sourceOptions].map(([key, label]) => (
                          <option key={key} value={key}>
                            {label}
                          </option>
                        ))}
                      </select>
                    </label>
                  ) : null}
                  <GroupControls projectId={pid} groups={groups.data} />
                </div>
              ) : groups.isError ? (
                <p role="alert">
                  Could not load workflow groups.{" "}
                  <button type="button" onClick={() => void groups.refetch()}>
                    Retry
                  </button>
                </p>
              ) : null}
              {workflows.isPending ? (
                <div className="card">
                  <LoadingState label="Loading workflows…" />
                </div>
              ) : workflows.error ? (
                <NetworkError
                  message={describeWorkflowError(workflows.error)}
                  onRetry={() => void workflows.refetch()}
                />
              ) : (workflows.data?.items.length ?? 0) === 0 &&
                (groups.data?.document.groups.length ?? 0) === 0 ? (
                <div className="card">
                  <EmptyState
                    title="No workflows yet"
                    message="Choose a curated blueprint, import JSON, or start from a blank canvas."
                  >
                    <button
                      type="button"
                      className="btn primary"
                      onClick={() => openCreateDialog("gallery")}
                    >
                      <FilePlus2 size={14} aria-hidden="true" />
                      New workflow
                    </button>
                  </EmptyState>
                </div>
              ) : (
                <div className="workflow-library">
                  {[
                    ...(groups.data?.document.groups ?? [])
                      .slice()
                      .sort((a, b) => a.name.localeCompare(b.name)),
                    { id: "", name: "Ungrouped" },
                  ].map((group) => {
                    const items = visibleItems.filter(
                      (item) =>
                        (groups.data?.document.memberships[groupKeyOf(item)] ?? "") === group.id,
                    );
                    return (
                      <section className="workflow-group" key={group.id || "ungrouped"}>
                        <details open>
                          <summary className="workflow-group-heading">
                            <ChevronDown
                              className="workflow-chevron"
                              size={16}
                              aria-hidden="true"
                            />
                            <span className="workflow-group-name">
                              {group.name} ({items.length})
                            </span>
                          </summary>
                          <div className="workflow-items">
                            {items.length === 0 ? (
                              <p className="workflow-group-empty">
                                No workflows in this group yet.
                              </p>
                            ) : (
                              items.map((item) => (
                                <article
                                  className="workflow-item"
                                  key={groupKeyOf(item)}
                                  data-testid={`workflow-row-${groupKeyOf(item)}`}
                                >
                                  <div className="workflow-item-icon">
                                    <Workflow size={17} aria-hidden="true" />
                                  </div>
                                  <div className="workflow-item-main">
                                    <Link className="workflow-item-title" to={editorPathOf(item)}>
                                      {item.name}
                                    </Link>
                                    {item.description ? (
                                      <p className="workflow-description">{item.description}</p>
                                    ) : null}
                                    <div className="workflow-meta">
                                      <span
                                        className="pill"
                                        data-testid="workflow-source-label"
                                        title={
                                          isExternalSource(item)
                                            ? `Source binding ${item.sourceBindingId ?? ""}`
                                            : "Built-in project source"
                                        }
                                      >
                                        {sourceLabelFor(item)}
                                      </span>
                                      {item.editMode === "read-only" ? (
                                        <span className="pill amber">Read-only</span>
                                      ) : null}
                                      <span className="mono" title={item.relativeFile}>
                                        {item.relativeFile}
                                      </span>
                                      <span>Updated {formatTime(item.updatedAt)}</span>
                                    </div>
                                  </div>
                                  <div className="workflow-item-status">
                                    <ValidationStatus item={item} />
                                  </div>
                                  <div className="workflow-item-actions">
                                    <details className="workflow-actions-menu">
                                      <summary aria-label={`Actions for ${item.name}`}>
                                        <MoreHorizontal size={18} aria-hidden="true" />
                                      </summary>
                                      <div className="workflow-actions-popover">
                                        {groups.data && groups.data.document.groups.length > 0 ? (
                                          <GroupSelect
                                            projectId={pid}
                                            workflowId={item.id}
                                            workflowKey={groupKeyOf(item)}
                                            groupLabel={
                                              isExternalSource(item)
                                                ? `${sourceLabelFor(item)}:${item.id}`
                                                : item.id
                                            }
                                            groups={groups.data}
                                          />
                                        ) : null}
                                        <button
                                          type="button"
                                          className="workflow-menu-item"
                                          disabled={
                                            rowActionBusy === item.id ||
                                            item.editMode === "read-only"
                                          }
                                          title={
                                            item.editMode === "read-only"
                                              ? "This workflow source is read-only."
                                              : undefined
                                          }
                                          onClick={(event) => {
                                            event.currentTarget
                                              .closest("details")
                                              ?.removeAttribute("open");
                                            void duplicateWorkflow(item);
                                          }}
                                        >
                                          <Copy size={14} aria-hidden="true" /> Duplicate workflow
                                        </button>
                                        <button
                                          type="button"
                                          className="workflow-menu-item"
                                          disabled={rowActionBusy === item.id}
                                          onClick={(event) => {
                                            event.currentTarget
                                              .closest("details")
                                              ?.removeAttribute("open");
                                            void exportWorkflow(item);
                                          }}
                                        >
                                          <Download size={14} aria-hidden="true" /> Export JSON
                                        </button>
                                        <hr className="workflow-menu-sep" />
                                        <button
                                          type="button"
                                          className="workflow-menu-delete"
                                          disabled={item.editMode === "read-only"}
                                          title={
                                            item.editMode === "read-only"
                                              ? "This workflow source is read-only."
                                              : undefined
                                          }
                                          onClick={() => {
                                            if (item.editMode === "read-only") return;
                                            setDeleteError(null);
                                            setDeleting(item);
                                          }}
                                        >
                                          <Trash2 size={14} aria-hidden="true" /> Delete workflow
                                        </button>
                                      </div>
                                    </details>
                                  </div>
                                </article>
                              ))
                            )}
                          </div>
                        </details>
                        {group.id && groups.data ? (
                          <GroupControls projectId={pid} groups={groups.data} groupId={group.id} />
                        ) : null}
                      </section>
                    );
                  })}
                </div>
              )}
              {workflows.data !== undefined && workflows.data.nextCursor !== null ? (
                <p className="faint" style={{ marginTop: 8 }}>
                  Only the first page of workflows is shown.
                </p>
              ) : null}
            </>
          ) : null}
        </div>
      </div>

      <CreateWorkflowDialog
        open={createOpen}
        projectId={pid}
        initialMode={createMode}
        initialSourceBindingId={
          sourceFilter !== "all" && sourceFilter !== "builtin" ? sourceFilter : undefined
        }
        onClose={() => setCreateOpen(false)}
        onCreated={(document) => {
          setCreateOpen(false);
          refetchList();
          const external = isExternalSource(document);
          const sourceBindingId = external ? (document.sourceBindingId ?? null) : null;
          navigate(
            sourceBindingId === null
              ? `/p/${pid}/w/${document.workflow.id}`
              : `/p/${pid}/w/${document.workflow.id}?sourceBindingId=${encodeURIComponent(sourceBindingId)}`,
          );
        }}
      />
      <RelinkProjectDialog
        open={relinkOpen}
        projectId={pid}
        projectName={project.name}
        onClose={() => setRelinkOpen(false)}
        onRelinked={() => {
          setRelinkOpen(false);
          void bootstrap.refetch();
          refetchList();
        }}
      />
      <ConfirmDialog
        open={deleting !== null}
        title="Delete workflow"
        message={
          deleting === null
            ? ""
            : `Delete "${deleting.name}"? The workflow file is removed; past runs keep their immutable snapshots.`
        }
        confirmLabel="Delete"
        danger
        busy={deletePending}
        onCancel={() => {
          if (deletePending) return;
          setDeleting(null);
          setDeleteError(null);
        }}
        onConfirm={() => void confirmDelete()}
      >
        {deleteError === null ? null : (
          <p className="editor-form-error" role="alert">
            {deleteError}
          </p>
        )}
      </ConfirmDialog>
    </>
  );
}
