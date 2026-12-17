import type {
  ArmedPollTriggerItem,
  ArmedWebhookTriggerItem,
  PollOutcome,
  PollTriggerState,
  WebhookTriggerState,
} from "@devchestra/api";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  Bot,
  CheckCircle2,
  Folder,
  FolderGit2,
  FolderPlus,
  PlayCircle,
  Radio,
  Terminal,
  Timer,
  Webhook,
} from "lucide-react";
import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { api, classifyError } from "../api/client.js";
import {
  queryKeys,
  useAllRuns,
  useApprovalsInbox,
  useArmedTriggers,
  useBootstrap,
} from "../api/hooks.js";
import { invalidatePollTrigger } from "../api/polling.js";
import { invalidateWebhookTrigger } from "../api/webhooks.js";
import { AddProjectDialog } from "../editor/controls/AddProjectDialog.js";
import { Topbar } from "../shell/Topbar.js";
import { formatCost, formatTime } from "../ui/format.js";
import { StatusPill } from "../ui/StatusPill.js";
import { AuthState, EmptyState, LoadingState, NetworkError } from "../ui/states.js";

type ArmedTriggerRow = ArmedPollTriggerItem | ArmedWebhookTriggerItem;

function formatInterval(seconds: number | null): string | null {
  if (seconds === null) return null;
  if (seconds % 3600 === 0) {
    const hours = seconds / 3600;
    return `Every ${hours === 1 ? "hour" : `${hours} hours`}`;
  }
  if (seconds % 60 === 0) {
    const mins = seconds / 60;
    return `Every ${mins === 1 ? "minute" : `${mins} minutes`}`;
  }
  return `Every ${seconds === 1 ? "second" : `${seconds} seconds`}`;
}

function triggerStatePill(state: PollTriggerState | WebhookTriggerState): {
  label: string;
  tone: string;
} {
  switch (state) {
    case "current":
      return { label: "Armed", tone: "green" };
    case "stale":
      return { label: "Stale", tone: "amber" };
    case "failing":
      return { label: "Failing", tone: "amber" };
    case "invalid":
      return { label: "Invalid", tone: "red" };
    case "off":
      return { label: "Off", tone: "" };
  }
}

function outcomeLabel(outcome: PollOutcome | null): string {
  switch (outcome) {
    case "triggered":
      return "Triggered";
    case "nothing":
      return "No match";
    case "duplicate":
      return "Duplicate";
    case "skipped":
      return "Skipped";
    case "failed":
      return "Failed";
    default:
      return "Ticked";
  }
}

function triggerRowKey(item: ArmedTriggerRow): string {
  return `${item.kind}:${item.projectId}:${item.sourceBindingId ?? "builtin"}:${item.workflowId}`;
}

export function HomePage() {
  const bootstrap = useBootstrap();
  const runs = useAllRuns();
  const inbox = useApprovalsInbox();
  const armedTriggers = useArmedTriggers();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [addOpen, setAddOpen] = useState(false);
  const [disarmError, setDisarmError] = useState<string | null>(null);

  const disarmMutation = useMutation({
    mutationFn: async (item: ArmedTriggerRow) => {
      const sourceBindingId = item.sourceBindingId ?? undefined;
      if (item.kind === "polling") {
        if (sourceBindingId === undefined) {
          await api.disarmPollTrigger(item.projectId, item.workflowId);
        } else {
          await api.disarmPollTrigger(item.projectId, item.workflowId, { sourceBindingId });
        }
      } else if (sourceBindingId === undefined) {
        await api.disarmWebhookTrigger(item.projectId, item.workflowId);
      } else {
        await api.disarmWebhookTrigger(item.projectId, item.workflowId, { sourceBindingId });
      }
      return item;
    },
    onMutate: () => {
      setDisarmError(null);
    },
    onError: (error) => {
      setDisarmError(classifyError(error).message);
    },
    onSettled: (_data, _error, item) => {
      if (item.kind === "polling") {
        void invalidatePollTrigger(
          queryClient,
          item.projectId,
          item.workflowId,
          item.sourceBindingId ?? undefined,
        );
      } else {
        void invalidateWebhookTrigger(
          queryClient,
          item.projectId,
          item.workflowId,
          item.sourceBindingId ?? undefined,
        );
      }
      void queryClient.invalidateQueries({ queryKey: queryKeys.armedTriggers });
    },
  });

  if (bootstrap.isPending) {
    return (
      <>
        <Topbar crumbs={[{ label: "Projects" }]} />
        <div className="content">
          <LoadingState label="Loading projects and recent runs…" />
        </div>
      </>
    );
  }
  const failure = bootstrap.error ? classifyError(bootstrap.error) : null;
  if (failure?.kind === "auth") {
    return (
      <>
        <Topbar crumbs={[{ label: "Projects" }]} />
        <div className="content">
          <AuthState />
        </div>
      </>
    );
  }
  if (failure) {
    return (
      <>
        <Topbar crumbs={[{ label: "Projects" }]} />
        <div className="content">
          <NetworkError
            message={failure.message}
            onRetry={() => {
              void bootstrap.refetch();
              void runs.refetch();
              void armedTriggers.refetch();
            }}
          />
        </div>
      </>
    );
  }

  const data = bootstrap.data;
  if (data === undefined) return null;
  const recent = runs.data?.items.slice(0, 8) ?? [];
  const projectNames = new Map(data.projects.map((p) => [p.id, p.name]));
  const armedItems: ArmedTriggerRow[] = [
    ...(armedTriggers.data?.polling ?? []),
    ...(armedTriggers.data?.webhooks ?? []),
  ].sort((a, b) => (b.armedAt ?? 0) - (a.armedAt ?? 0));
  const pendingDisarmKey =
    disarmMutation.isPending && disarmMutation.variables
      ? triggerRowKey(disarmMutation.variables)
      : null;

  return (
    <>
      <Topbar crumbs={[{ label: "Projects" }]} />
      <div className="content">
        <div className="page home">
          <div className="home-head">
            <div className="grow">
              <h1>Projects</h1>
              <p>
                Local projects and their runs. Register an existing folder, author workflows in the
                editor, and open runs in the read-only viewer.
              </p>
            </div>
            <button type="button" className="btn primary" onClick={() => setAddOpen(true)}>
              <FolderPlus size={14} aria-hidden="true" />
              Add project
            </button>
          </div>

          <dl className="home-summary">
            <div>
              <dd>{data.projects.length}</dd>
              <dt>Projects</dt>
            </div>
            <div>
              <dd>{data.counts.runs}</dd>
              <dt>Runs</dt>
            </div>
            <div className={data.counts.activeRuns > 0 ? "live" : undefined}>
              <dd>{data.counts.activeRuns}</dd>
              <dt>Active runs</dt>
            </div>
            <div className={armedItems.length > 0 ? "armed" : undefined}>
              <dd>{armedItems.length}</dd>
              <dt>Armed triggers</dt>
            </div>
          </dl>

          <section className="home-section">
            <div className="home-section-head">
              <h2>Workspaces</h2>
            </div>
            {data.projects.length === 0 ? (
              <div className="card">
                <EmptyState
                  title="No projects yet"
                  message="Register an existing folder to start authoring workflows."
                >
                  <button type="button" className="btn" onClick={() => setAddOpen(true)}>
                    <FolderPlus size={14} aria-hidden="true" />
                    Add project
                  </button>
                </EmptyState>
              </div>
            ) : (
              <div className="card home-table-wrap">
                <table className="table home-table">
                  <thead>
                    <tr>
                      <th>Project</th>
                      <th>Kind</th>
                      <th>State</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.projects.map((project) => (
                      <tr key={project.id}>
                        <td>
                          <div className="home-project">
                            <span className="home-project-icon">
                              {project.kind === "git" ? (
                                <FolderGit2 size={16} aria-hidden="true" />
                              ) : (
                                <Folder size={16} aria-hidden="true" />
                              )}
                            </span>
                            <span className="home-project-text">
                              <Link to={`/p/${project.id}/workflows`}>{project.name}</Link>
                              <span className="mono faint" title={project.path}>
                                {project.path}
                              </span>
                            </span>
                          </div>
                        </td>
                        <td className="muted">{project.kind}</td>
                        <td>
                          {project.missing ? (
                            <span className="pill amber">Missing path</span>
                          ) : (
                            <span className="pill green">Available</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className="home-section" id="needs-approval">
            <div className="home-section-head">
              <h2>Needs approval</h2>
            </div>
            {inbox.isPending ? (
              <div className="home-note" data-testid="inbox-loading" aria-busy="true">
                <p>Loading pending approvals…</p>
              </div>
            ) : inbox.isError ? (
              <div className="home-note error" data-testid="inbox-error" role="alert">
                <p>{classifyError(inbox.error).message}</p>
                <button type="button" className="btn sm" onClick={() => void inbox.refetch()}>
                  Retry
                </button>
              </div>
            ) : (
              (() => {
                const items = inbox.data?.pages.flatMap((p) => p.items) ?? [];
                if (items.length === 0) {
                  return (
                    <div className="home-note" data-testid="inbox-empty">
                      <CheckCircle2 size={14} aria-hidden="true" />
                      <p>No pending approvals.</p>
                    </div>
                  );
                }
                return (
                  <div className="card home-table-wrap" data-testid="inbox-list">
                    <table className="table home-table">
                      <thead>
                        <tr>
                          <th>Run</th>
                          <th>Project</th>
                          <th>Path</th>
                          <th>Message</th>
                        </tr>
                      </thead>
                      <tbody>
                        {items.map((approval) => (
                          <tr
                            key={`${approval.runId}:${approval.path}`}
                            data-testid={`inbox-${approval.runId}`}
                          >
                            <td>
                              <Link
                                to={`/p/${approval.projectId}/r/${approval.runId}?path=${encodeURIComponent(approval.path)}`}
                                className="home-run-link"
                              >
                                Run #{approval.runNumber}
                              </Link>
                            </td>
                            <td className="muted">
                              {projectNames.get(approval.projectId) ?? approval.projectId}
                            </td>
                            <td className="mono">{approval.path}</td>
                            <td className="home-ellipsis" title={approval.message}>
                              {approval.message}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    {inbox.hasNextPage ? (
                      <div className="home-table-foot">
                        <button
                          type="button"
                          className="btn sm"
                          data-testid="inbox-load-more"
                          onClick={() => void inbox.fetchNextPage()}
                          disabled={inbox.isFetchingNextPage}
                        >
                          {inbox.isFetchingNextPage ? "Loading…" : "Load more"}
                        </button>
                      </div>
                    ) : null}
                  </div>
                );
              })()
            )}
          </section>

          <section
            className="home-section"
            id="armed-triggers"
            data-testid="armed-triggers-section"
          >
            <div className="home-section-head">
              <h2>Armed triggers</h2>
              {armedItems.length > 0 ? (
                <span className="home-section-count">{armedItems.length}</span>
              ) : null}
            </div>
            {disarmError ? (
              <div className="home-note error" role="alert" style={{ marginBottom: 12 }}>
                <p>{disarmError}</p>
              </div>
            ) : null}
            {armedTriggers.isPending ? (
              <div
                className="home-note neutral"
                data-testid="armed-triggers-loading"
                aria-busy="true"
              >
                <p>Loading armed triggers…</p>
              </div>
            ) : armedTriggers.isError ? (
              <div className="home-note error" data-testid="armed-triggers-error" role="alert">
                <p>{classifyError(armedTriggers.error).message}</p>
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => void armedTriggers.refetch()}
                >
                  Retry
                </button>
              </div>
            ) : armedItems.length === 0 ? (
              <div className="home-note neutral" data-testid="armed-triggers-empty">
                <Radio size={14} aria-hidden="true" />
                <p>No armed polling or webhook triggers.</p>
              </div>
            ) : (
              <div className="card home-table-wrap" data-testid="armed-triggers-list">
                <table className="table home-table">
                  <thead>
                    <tr>
                      <th>Workflow</th>
                      <th>Project</th>
                      <th>Trigger</th>
                      <th>State</th>
                      <th>Activity</th>
                      <th className="home-actions-col">Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {armedItems.map((item) => {
                      const key = triggerRowKey(item);
                      const pill = triggerStatePill(item.state);
                      const isDisarming = pendingDisarmKey === key;
                      return (
                        <tr key={key} data-testid={`armed-trigger-${item.kind}-${item.workflowId}`}>
                          <td>
                            <Link
                              to={
                                item.sourceBindingId === null || item.sourceBindingId === undefined
                                  ? `/p/${item.projectId}/w/${item.workflowId}`
                                  : `/p/${item.projectId}/w/${item.workflowId}?sourceBindingId=${encodeURIComponent(item.sourceBindingId)}`
                              }
                              className="home-run-link"
                            >
                              {item.kind === "polling" ? (
                                <Timer size={14} aria-hidden="true" />
                              ) : (
                                <Webhook size={14} aria-hidden="true" />
                              )}
                              {item.workflowName}
                            </Link>
                            {item.sourceBindingId === null ||
                            item.sourceBindingId === undefined ? null : (
                              <span className="pill" style={{ marginLeft: 8 }}>
                                {item.sourceBindingId}
                              </span>
                            )}
                          </td>
                          <td className="muted">{item.projectName}</td>
                          <td>
                            {item.kind === "polling" ? (
                              <>
                                <span className="home-trigger-kind">
                                  {item.probeType === "agent" ? (
                                    <Bot size={13} aria-hidden="true" />
                                  ) : (
                                    <Terminal size={13} aria-hidden="true" />
                                  )}
                                  {item.probeType === "agent"
                                    ? "Agent poll"
                                    : item.probeType === "shell"
                                      ? "Shell poll"
                                      : "Poll"}
                                </span>
                                {item.intervalSeconds !== null ? (
                                  <span className="home-trigger-meta">
                                    {formatInterval(item.intervalSeconds)}
                                  </span>
                                ) : null}
                              </>
                            ) : (
                              <>
                                <span className="home-trigger-kind">
                                  <Webhook size={13} aria-hidden="true" />
                                  Webhook
                                </span>
                                <span
                                  className="home-trigger-meta mono"
                                  title={item.url ?? item.hookId}
                                >
                                  {item.hookId}
                                </span>
                              </>
                            )}
                          </td>
                          <td>
                            <span className={`pill${pill.tone ? ` ${pill.tone}` : ""}`}>
                              {pill.label}
                            </span>
                          </td>
                          <td className="muted num-text">
                            {item.kind === "polling" ? (
                              <>
                                {item.lastTickAt !== null ? (
                                  <span>
                                    {outcomeLabel(item.lastOutcome)} · {formatTime(item.lastTickAt)}
                                  </span>
                                ) : (
                                  <span>Waiting for first tick</span>
                                )}
                                {item.lastError ? (
                                  <span className="home-trigger-error" title={item.lastError}>
                                    {item.lastError}
                                  </span>
                                ) : item.nextDueAt !== null ? (
                                  <span className="home-trigger-meta">
                                    Next · {formatTime(item.nextDueAt)}
                                  </span>
                                ) : null}
                              </>
                            ) : (
                              <>
                                {item.lastDeliveryAt !== null ? (
                                  <span>Last delivery · {formatTime(item.lastDeliveryAt)}</span>
                                ) : (
                                  <span>No deliveries yet</span>
                                )}
                                {item.refreshError ? (
                                  <span className="home-trigger-error" title={item.refreshError}>
                                    {item.refreshError}
                                  </span>
                                ) : null}
                              </>
                            )}
                          </td>
                          <td className="home-actions-col">
                            <button
                              type="button"
                              className="btn sm"
                              disabled={isDisarming}
                              onClick={() => disarmMutation.mutate(item)}
                            >
                              {isDisarming ? "Disarming…" : "Disarm"}
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className="home-section">
            <div className="home-section-head">
              <h2>Recent runs</h2>
            </div>
            {recent.length === 0 ? (
              <div className="card">
                <EmptyState
                  title="No runs yet"
                  message="Run a workflow with the DevChestra CLI; it will appear here and update live."
                />
              </div>
            ) : (
              <div className="card home-table-wrap">
                <table className="table home-table">
                  <thead>
                    <tr>
                      <th>Run</th>
                      <th>Workflow</th>
                      <th>Project</th>
                      <th>Status</th>
                      <th>Started</th>
                      <th className="num">Cost</th>
                    </tr>
                  </thead>
                  <tbody>
                    {recent.map((run) => (
                      <tr key={run.id}>
                        <td>
                          <Link to={`/p/${run.projectId}/r/${run.id}`} className="home-run-link">
                            <PlayCircle size={14} aria-hidden="true" />#{run.runNumber}
                          </Link>
                        </td>
                        <td className="home-workflow">
                          {run.workflowName ?? run.workflowId}
                          {run.sourceAlias !== null && run.sourceAlias !== undefined ? (
                            <span className="pill" style={{ marginLeft: 6 }}>
                              {run.sourceAlias}
                            </span>
                          ) : run.sourceBindingId !== null && run.sourceBindingId !== undefined ? (
                            <span className="pill" style={{ marginLeft: 6 }}>
                              External source
                            </span>
                          ) : null}
                        </td>
                        <td className="muted">{run.projectName}</td>
                        <td>
                          <StatusPill status={run.status} />
                        </td>
                        <td className="muted num-text">
                          {formatTime(run.startedAt ?? run.createdAt)}
                        </td>
                        <td className="num">{formatCost(run.costUsd)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>
      </div>
      <AddProjectDialog
        open={addOpen}
        onClose={() => setAddOpen(false)}
        onRegistered={(projectId) => {
          setAddOpen(false);
          navigate(`/p/${projectId}/workflows`);
        }}
      />
    </>
  );
}
