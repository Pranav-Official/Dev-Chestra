import { type RunStatus, workflowGroupKey } from "@devchestra/core";
import { GitCompareArrows, History, PlayCircle } from "lucide-react";
import { useMemo, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { classifyError } from "../api/client.js";
import { useBootstrap, useProjectRuns, useProjectWorkflows } from "../api/hooks.js";
import { isExternalSource, sourceLabelFor } from "../api/workflowSources.js";
import { Topbar } from "../shell/Topbar.js";
import { formatCost, formatTime } from "../ui/format.js";
import { ProjectHeader } from "../ui/ProjectHeader.js";
import { StatusPill } from "../ui/StatusPill.js";
import {
  AuthState,
  EmptyState,
  LoadingState,
  MissingProjectBanner,
  NetworkError,
  NotFoundState,
} from "../ui/states.js";
import { WorkspaceActions } from "../ui/WorkspaceActions.js";

const STATUS_FILTERS: { value: RunStatus | "all"; label: string }[] = [
  { value: "all", label: "All" },
  { value: "running", label: "Running" },
  { value: "paused", label: "Paused" },
  { value: "waiting_approval", label: "Waiting for approval" },
  { value: "succeeded", label: "Succeeded" },
  { value: "failed", label: "Failed" },
  { value: "cancelled", label: "Cancelled" },
  { value: "rejected", label: "Rejected" },
];

function parseStatus(value: string | null): RunStatus | undefined {
  if (value === null) return undefined;
  return STATUS_FILTERS.some((item) => item.value === value) && value !== "all"
    ? (value as RunStatus)
    : undefined;
}

export function ProjectRunsPage() {
  const { pid = "" } = useParams();
  const [params, setParams] = useSearchParams();
  const bootstrap = useBootstrap();
  const status = parseStatus(params.get("status"));
  const workflow = params.get("workflow") ?? undefined;
  const sourceBindingId = params.get("sourceBindingId") ?? undefined;
  const archived = params.get("archived") === "true";
  const runsQuery = useProjectRuns(pid, status, workflow, archived, sourceBindingId);
  const managedWorkflows = useProjectWorkflows(
    pid,
    bootstrap.data?.projects.some((project) => project.id === pid && !project.missing) ?? false,
  );
  const runs = useMemo(
    () => runsQuery.data?.pages.flatMap((page) => page.items) ?? [],
    [runsQuery.data],
  );
  const [compareMode, setCompareMode] = useState(false);
  const [selectedCompareIds, setSelectedCompareIds] = useState<string[]>([]);

  const toggleCompareRun = (runId: string): void => {
    setSelectedCompareIds((prev) => {
      if (prev.includes(runId)) return prev.filter((id) => id !== runId);
      if (prev.length >= 2) return [prev[1] ?? runId, runId];
      return [...prev, runId];
    });
  };

  const selectedCompareRuns = useMemo(() => {
    const byId = new Map<string, (typeof runs)[number]>(runs.map((r) => [r.id, r]));
    return selectedCompareIds
      .map((id) => byId.get(id))
      .filter((r): r is NonNullable<typeof r> => r !== undefined)
      .sort((a, b) => a.runNumber - b.runNumber);
  }, [runs, selectedCompareIds]);

  const update = (key: string, value: string | null): void => {
    const next = new URLSearchParams(params);
    if (value === null || value === "" || value === "all") next.delete(key);
    else next.set(key, value);
    if (key === "workflow" && (value === null || value === "")) next.delete("sourceBindingId");
    setParams(next, { replace: true });
  };

  const selectWorkflow = (keyValue: string, entrySource: string | undefined): void => {
    const next = new URLSearchParams(params);
    if (keyValue === "") {
      next.delete("workflow");
      next.delete("sourceBindingId");
    } else {
      next.set("workflow", keyValue);
      if (entrySource === undefined) next.delete("sourceBindingId");
      else next.set("sourceBindingId", entrySource);
    }
    setParams(next, { replace: true });
  };

  if (bootstrap.isPending) {
    return (
      <>
        <Topbar crumbs={[{ label: "Projects", to: "/" }, { label: "Project" }]} />
        <div className="content">
          <LoadingState label="Loading project…" />
        </div>
      </>
    );
  }
  const failure = bootstrap.error ? classifyError(bootstrap.error) : null;
  if (failure?.kind === "auth") {
    return (
      <>
        <Topbar crumbs={[{ label: "Projects", to: "/" }, { label: "Project" }]} />
        <div className="content">
          <AuthState />
        </div>
      </>
    );
  }
  if (failure) {
    return (
      <>
        <Topbar crumbs={[{ label: "Projects", to: "/" }, { label: "Project" }]} />
        <div className="content">
          <NetworkError message={failure.message} onRetry={() => void bootstrap.refetch()} />
        </div>
      </>
    );
  }
  const project = bootstrap.data?.projects.find((item) => item.id === pid);
  if (project === undefined) {
    return (
      <>
        <Topbar crumbs={[{ label: "Projects", to: "/" }, { label: "Not found" }]} />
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

  const workflows = new Map<
    string,
    { id: string; name: string; sourceBindingId: string | null; sourceLabel: string | null }
  >();
  for (const item of managedWorkflows.data?.items ?? []) {
    const external = isExternalSource(item);
    const bindingId = external ? (item.sourceBindingId ?? null) : null;
    const key = workflowGroupKey({ sourceBindingId: bindingId, workflowId: item.id });
    workflows.set(key, {
      id: item.id,
      name: item.name,
      sourceBindingId: bindingId,
      sourceLabel: external ? sourceLabelFor(item) : null,
    });
  }
  for (const run of runs) {
    const bindingId = run.sourceBindingId ?? null;
    const key = workflowGroupKey({ sourceBindingId: bindingId, workflowId: run.workflowId });
    if (!workflows.has(key)) {
      workflows.set(key, {
        id: run.workflowId,
        name: run.workflowName ?? run.workflowId,
        sourceBindingId: bindingId,
        sourceLabel: bindingId === null ? null : (run.sourceAlias ?? "External source"),
      });
    }
  }
  const selectedWorkflowKey = workflow
    ? workflowGroupKey({
        sourceBindingId: sourceBindingId ?? null,
        workflowId: workflow,
      })
    : "";
  if (selectedWorkflowKey !== "" && workflow !== undefined && !workflows.has(selectedWorkflowKey)) {
    workflows.set(selectedWorkflowKey, {
      id: workflow,
      name: workflow,
      sourceBindingId: sourceBindingId ?? null,
      sourceLabel: sourceBindingId === undefined ? null : "External source",
    });
  }

  return (
    <>
      <Topbar
        crumbs={[{ label: "Projects", to: "/" }, { label: project.name }, { label: "Runs" }]}
      />
      <div className="content">
        <div className="page">
          <ProjectHeader project={project} section="runs" />

          {project.missing ? <MissingProjectBanner projectName={project.name} /> : null}

          <div className="runs-heading">
            <h2>Run history</h2>
            <p>Review runs for workflows in this project.</p>
          </div>
          <div className="row wrap" style={{ marginTop: 16 }}>
            <button
              type="button"
              className={`chip${!archived ? " on" : ""}`}
              aria-pressed={!archived}
              onClick={() => update("archived", null)}
            >
              History
            </button>
            <button
              type="button"
              className={`chip${archived ? " on" : ""}`}
              aria-pressed={archived}
              onClick={() => update("archived", "true")}
            >
              Archived
            </button>
            <span className="sp" />
            {runs.length >= 2 ? (
              <button
                type="button"
                className={`btn sm${compareMode ? " primary" : ""}`}
                aria-pressed={compareMode}
                data-testid="compare-runs-toggle"
                onClick={() => {
                  setCompareMode((prev) => {
                    if (prev) setSelectedCompareIds([]);
                    return !prev;
                  });
                }}
              >
                <GitCompareArrows size={13} aria-hidden="true" />
                {compareMode ? "Done comparing" : "Compare runs"}
              </button>
            ) : null}
            {workflow && !archived ? (
              <WorkspaceActions
                projectId={pid}
                workflowId={workflow}
                sourceBindingId={sourceBindingId ?? null}
              />
            ) : null}
          </div>
          <div className="row wrap filters" style={{ marginTop: 16 }}>
            {STATUS_FILTERS.map((filter) => (
              <button
                key={filter.value}
                type="button"
                className={`chip${(status ?? "all") === filter.value ? " on" : ""}`}
                aria-pressed={(status ?? "all") === filter.value}
                onClick={() => update("status", filter.value === "all" ? null : filter.value)}
              >
                {filter.label}
              </button>
            ))}
          </div>

          {workflows.size > 0 ? (
            <div className="row wrap" style={{ marginBottom: 12 }}>
              <span className="faint">Workflow</span>
              <select
                className="input"
                style={{ width: 280 }}
                value={selectedWorkflowKey}
                aria-label="Filter by workflow"
                onChange={(event) => {
                  const entry = workflows.get(event.target.value);
                  selectWorkflow(entry?.id ?? "", entry?.sourceBindingId ?? undefined);
                }}
              >
                <option value="">All workflows</option>
                {[...workflows].map(([key, entry]) => (
                  <option key={key} value={key}>
                    {entry.sourceLabel === null ? entry.name : `${entry.sourceLabel}:${entry.name}`}
                  </option>
                ))}
              </select>
              {workflow ? (
                <button
                  type="button"
                  className="btn sm ghost"
                  onClick={() => selectWorkflow("", undefined)}
                >
                  Clear
                </button>
              ) : null}
            </div>
          ) : null}

          {runsQuery.isPending ? (
            <div className="card">
              <LoadingState label="Loading runs…" />
            </div>
          ) : runsQuery.error ? (
            <NetworkError
              message={classifyError(runsQuery.error).message}
              onRetry={() => void runsQuery.refetch()}
            />
          ) : runs.length === 0 ? (
            <div className="card">
              <EmptyState
                title="No runs match"
                message="Start a workflow from the DevChestra CLI, or clear the filters."
              />
            </div>
          ) : (
            <div className="card runs-table">
              <table className="table">
                <thead>
                  <tr>
                    {compareMode ? (
                      <th style={{ width: 36 }}>
                        <span className="sr-only">Select to compare</span>
                      </th>
                    ) : null}
                    <th>Run</th>
                    <th>Workflow</th>
                    <th>Status</th>
                    <th>Started</th>
                    <th>Cost</th>
                    <th>Tokens</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {runs.map((run) => {
                    const isChecked = selectedCompareIds.includes(run.id);
                    return (
                      <tr key={run.id} className={`click${isChecked ? " compare-selected" : ""}`}>
                        {compareMode ? (
                          <td>
                            <input
                              type="checkbox"
                              className="runs-compare-check"
                              checked={isChecked}
                              aria-label={`Select Run #${run.runNumber} to compare`}
                              data-testid={`compare-check-${run.id}`}
                              onChange={() => toggleCompareRun(run.id)}
                            />
                          </td>
                        ) : null}
                        <td>
                          <Link
                            to={`/p/${pid}/r/${run.id}`}
                            className="row"
                            style={{ gap: 6, fontWeight: 600 }}
                          >
                            <PlayCircle size={14} aria-hidden="true" />#{run.runNumber}
                          </Link>
                        </td>
                        <td>
                          {run.workflowName ?? run.workflowId}
                          {run.sourceBindingId !== null && run.sourceBindingId !== undefined ? (
                            <span
                              className="pill"
                              style={{ marginLeft: 6 }}
                              title={run.workflowRelativePath ?? undefined}
                              data-testid="run-source-label"
                            >
                              {run.sourceAlias ?? "External source"}
                            </span>
                          ) : null}
                        </td>
                        <td>
                          <StatusPill status={run.status} />
                        </td>
                        <td className="muted">{formatTime(run.startedAt ?? run.createdAt)}</td>
                        <td>{formatCost(run.costUsd)}</td>
                        <td className="muted">{run.tokens.toLocaleString()}</td>
                        <td>
                          <WorkspaceActions projectId={pid} run={run} />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              {runsQuery.hasNextPage ? (
                <div className="row" style={{ padding: 12, justifyContent: "center" }}>
                  <button
                    type="button"
                    className="btn sm"
                    disabled={runsQuery.isFetchingNextPage}
                    onClick={() => void runsQuery.fetchNextPage()}
                  >
                    <History size={13} aria-hidden="true" />
                    {runsQuery.isFetchingNextPage ? "Loading…" : "Load more runs"}
                  </button>
                </div>
              ) : null}
            </div>
          )}

          {compareMode || selectedCompareRuns.length > 0 ? (
            <div className="runs-compare-bar" data-testid="runs-compare-bar" role="status">
              <GitCompareArrows
                size={15}
                className="ic"
                style={{ color: "var(--accent)" }}
                aria-hidden="true"
              />
              {selectedCompareRuns.length === 2 &&
              selectedCompareRuns[0] !== undefined &&
              selectedCompareRuns[1] !== undefined ? (
                <>
                  <span>
                    Ready to compare <b>Run #{selectedCompareRuns[0].runNumber}</b> vs{" "}
                    <b>Run #{selectedCompareRuns[1].runNumber}</b>
                  </span>
                  <span className="sp" />
                  <button
                    type="button"
                    className="btn sm ghost"
                    onClick={() => setSelectedCompareIds([])}
                  >
                    Clear
                  </button>
                  <Link
                    className="btn sm primary"
                    data-testid="runs-compare-go"
                    to={`/p/${pid}/compare?a=${encodeURIComponent(selectedCompareRuns[0].id)}&b=${encodeURIComponent(selectedCompareRuns[1].id)}`}
                  >
                    Compare Run #{selectedCompareRuns[0].runNumber} vs Run #
                    {selectedCompareRuns[1].runNumber}
                  </Link>
                </>
              ) : selectedCompareRuns.length === 1 && selectedCompareRuns[0] !== undefined ? (
                <>
                  <span>
                    Selected <b>Run #{selectedCompareRuns[0].runNumber}</b> — pick 1 more run to
                    compare.
                  </span>
                  <span className="sp" />
                  <button
                    type="button"
                    className="btn sm ghost"
                    onClick={() => setSelectedCompareIds([])}
                  >
                    Clear
                  </button>
                </>
              ) : (
                <span>Select any 2 runs to compare execution metrics and output diffs.</span>
              )}
            </div>
          ) : null}
        </div>
      </div>
    </>
  );
}
