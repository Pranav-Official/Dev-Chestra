import type { RunDetailResponse, RunSummary } from "@devchestra/api";
import type { EventEnvelope, JsonValue } from "@devchestra/core";
import { useQuery } from "@tanstack/react-query";
import {
  ArrowDown,
  ArrowLeftRight,
  ArrowRight,
  ArrowUp,
  Bot,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Files,
  Flag,
  GitBranch,
  GitCompareArrows,
  GitMerge,
  Info,
  ListOrdered,
  Play,
  Repeat,
  ShieldCheck,
  TerminalSquare,
} from "lucide-react";
import { Fragment, useEffect, useMemo, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { api, classifyError } from "../api/client.js";
import { collectHistory } from "../api/history.js";
import { useBootstrap, useProjectRuns } from "../api/hooks.js";
import {
  compareRuns,
  type DeltaMetric,
  diffJsonValues,
  type JsonDiffEntry,
  type JsonDiffResult,
  type NodeComparisonRow,
  type ProviderModelRef,
} from "../run/compareModel.js";
import { Topbar } from "../shell/Topbar.js";
import {
  formatCost,
  formatDurationCompact,
  formatPctDelta,
  formatSignedCost,
  formatSignedDuration,
  formatSignedTokens,
  formatTime,
  formatTokens,
  jsonText,
} from "../ui/format.js";
import { ProviderIcon } from "../ui/ProviderIcon.js";
import { StatusPill } from "../ui/StatusPill.js";
import {
  AuthState,
  EmptyState,
  LoadingState,
  MissingProjectBanner,
  NetworkError,
  NotFoundState,
} from "../ui/states.js";
import "../styles/compare.css";

interface LoadedRun {
  detail: RunDetailResponse;
  events: EventEnvelope[];
}

type NodeFilter = "all" | "changed" | "regressions" | "outputs";

async function loadComparableRun(runId: string, signal?: AbortSignal): Promise<LoadedRun> {
  const opts = signal ? { signal } : {};
  const detail = await api.getRun(runId, opts);
  let events: EventEnvelope[] = [];
  if (detail.watermark > 0) {
    try {
      events = await collectHistory(
        (after) => api.listRunEvents(runId, { after, upTo: detail.watermark, limit: 500 }, opts),
        detail.watermark,
      );
    } catch {
      events = [];
    }
  }
  return { detail, events };
}

function useComparableRun(runId: string | null) {
  return useQuery({
    queryKey: ["compare-run", runId ?? ""],
    queryFn: ({ signal }) => loadComparableRun(runId ?? "", signal),
    enabled: runId !== null && runId.length > 0,
    staleTime: 10_000,
    retry: false,
  });
}

function useNodeOutput(runId: string | null, outputId: string | null, enabled: boolean) {
  return useQuery({
    queryKey: ["compare-output", runId ?? "", outputId ?? ""],
    queryFn: ({ signal }) => api.getRunOutput(runId ?? "", outputId ?? "", { signal }),
    enabled: enabled && runId !== null && outputId !== null && outputId.length > 0,
    staleTime: 60_000,
    retry: false,
  });
}

function suggestSecondRun(runs: readonly RunSummary[], primaryId: string): string | null {
  const primary = runs.find((r) => r.id === primaryId);
  if (primary) {
    const sameWorkflow = runs.filter(
      (r) => r.id !== primaryId && r.workflowId === primary.workflowId,
    );
    // Prefer the most recent earlier run of the same workflow
    const previous = sameWorkflow
      .filter((r) => r.runNumber < primary.runNumber)
      .sort((x, y) => y.runNumber - x.runNumber)[0];
    if (previous) return previous.id;
    const otherSame = sameWorkflow[0];
    if (otherSame) return otherSame.id;
  }
  return runs.find((r) => r.id !== primaryId)?.id ?? null;
}

function suggestInitialPair(runs: readonly RunSummary[]): { a: string | null; b: string | null } {
  if (runs.length < 2) {
    return { a: runs[0]?.id ?? null, b: null };
  }
  // Prefer the newest pair belonging to the same workflow (baseline = older, comparison = newer)
  const byWorkflow = new Map<string, RunSummary[]>();
  for (const run of runs) {
    const list = byWorkflow.get(run.workflowId) ?? [];
    list.push(run);
    byWorkflow.set(run.workflowId, list);
  }
  for (const group of byWorkflow.values()) {
    if (group.length >= 2) {
      const sorted = [...group].sort((x, y) => y.runNumber - x.runNumber);
      const newer = sorted[0];
      const older = sorted[1];
      if (older && newer) return { a: older.id, b: newer.id };
    }
  }
  return { a: runs[1]?.id ?? null, b: runs[0]?.id ?? null };
}

function formatRunOption(run: RunSummary): string {
  const wf = run.workflowName ?? run.workflowId;
  return `#${run.runNumber} · ${wf} · ${run.status} · ${formatCost(run.costUsd)}`;
}

function formatJsonInline(value: JsonValue | undefined): string {
  if (value === undefined) return "—";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean" || value === null) {
    return String(value);
  }
  const text = JSON.stringify(value);
  return text.length > 140 ? `${text.slice(0, 137)}…` : text;
}

function KindIcon({ kind }: { kind: string }) {
  if (kind === "start") return <Play size={12} className="ic faint" aria-hidden="true" />;
  if (kind === "agent") return <Bot size={12} className="ic faint" aria-hidden="true" />;
  if (kind === "shell") return <TerminalSquare size={12} className="ic faint" aria-hidden="true" />;
  if (kind === "gate") return <GitBranch size={12} className="ic faint" aria-hidden="true" />;
  if (kind === "join") return <GitMerge size={12} className="ic faint" aria-hidden="true" />;
  if (kind === "approval") return <ShieldCheck size={12} className="ic faint" aria-hidden="true" />;
  if (kind === "loop") return <Repeat size={12} className="ic faint" aria-hidden="true" />;
  if (kind === "foreach" || kind === "map")
    return <ListOrdered size={12} className="ic faint" aria-hidden="true" />;
  if (kind === "workflow") return <Files size={12} className="ic faint" aria-hidden="true" />;
  return <Flag size={12} className="ic faint" aria-hidden="true" />;
}

function DeltaBadge({
  metric,
  formatted,
  testId,
}: {
  metric: DeltaMetric;
  formatted: string;
  testId?: string;
}) {
  if (metric.delta === null) {
    return (
      <span className="cmp-delta neutral" data-testid={testId}>
        —
      </span>
    );
  }
  const pct = formatPctDelta(metric.pctChange);
  const label = pct ? `${formatted} (${pct})` : formatted;
  return (
    <span className={`cmp-delta ${metric.direction}`} data-testid={testId}>
      {metric.direction === "improved" ? (
        <ArrowDown size={11} className="ic" aria-hidden="true" />
      ) : metric.direction === "regressed" ? (
        <ArrowUp size={11} className="ic" aria-hidden="true" />
      ) : null}
      <span>{label}</span>
    </span>
  );
}

function ProviderLine({
  sideLabel,
  refVal,
  changed,
}: {
  sideLabel: string;
  refVal: ProviderModelRef;
  changed: boolean;
}) {
  const label = [refVal.cli, refVal.model].filter(Boolean).join(" / ");
  if (!label) {
    return (
      <span className="cmp-provider-line">
        <span className="cmp-side-key">{sideLabel}</span>
        <span className="faint">—</span>
      </span>
    );
  }
  return (
    <span className={`cmp-provider-line${changed ? " changed" : ""}`}>
      <span className="cmp-side-key">{sideLabel}</span>
      {refVal.cli ? <ProviderIcon cli={refVal.cli} size={12} /> : null}
      <span>{label}</span>
    </span>
  );
}

function JsonDiffList({ diff, testId }: { diff: JsonDiffResult; testId?: string }) {
  if (diff.entries.length === 0) {
    return (
      <p className="muted" style={{ fontSize: 12 }} data-testid={testId}>
        Identical structured JSON output.
      </p>
    );
  }
  return (
    <div className="cmp-diff-list" data-testid={testId}>
      {diff.entries.map((entry: JsonDiffEntry) => (
        <div key={`${entry.kind}:${entry.path}`} className={`cmp-diff-entry kind-${entry.kind}`}>
          <span className="cmp-diff-sym" title={entry.kind}>
            <span className="sr-only">{entry.kind}</span>
            <span aria-hidden="true">
              {entry.kind === "added" ? "+" : entry.kind === "removed" ? "−" : "~"}
            </span>
          </span>
          <span className="cmp-diff-path">{entry.path}</span>
          <span className="cmp-diff-vals">
            {entry.kind === "removed" ? (
              <span className="cmp-val-old">{formatJsonInline(entry.before)}</span>
            ) : entry.kind === "added" ? (
              <span className="cmp-val-new">{formatJsonInline(entry.after)}</span>
            ) : (
              <>
                <span className="cmp-val-old">{formatJsonInline(entry.before)}</span>
                <ArrowRight size={11} className="ic faint" aria-hidden="true" />
                <span className="cmp-val-new">{formatJsonInline(entry.after)}</span>
              </>
            )}
          </span>
        </div>
      ))}
      {diff.truncated ? (
        <div className="cmp-diff-entry">
          <span className="cmp-diff-sym">…</span>
          <span className="faint">Diff truncated at 500 entries</span>
          <span />
        </div>
      ) : null}
    </div>
  );
}

function NodeOutputDiffRow({
  runIdA,
  runIdB,
  runNumberA,
  runNumberB,
  row,
}: {
  runIdA: string;
  runIdB: string;
  runNumberA: number;
  runNumberB: number;
  row: NodeComparisonRow;
}) {
  const [showRaw, setShowRaw] = useState(false);
  const outA = useNodeOutput(runIdA, row.outputIdA, row.outputIdA !== null);
  const outB = useNodeOutput(runIdB, row.outputIdB, row.outputIdB !== null);

  const loading =
    (row.outputIdA !== null && outA.isPending) || (row.outputIdB !== null && outB.isPending);
  const error = outA.error ?? outB.error;

  const valA = row.outputIdA !== null ? (outA.data?.data ?? null) : undefined;
  const valB = row.outputIdB !== null ? (outB.data?.data ?? null) : undefined;
  const diff = useMemo(
    () => (loading || error ? null : diffJsonValues(valA, valB)),
    [loading, error, valA, valB],
  );

  return (
    <tr className="cmp-diff-row" data-testid={`compare-diff-row-${row.path}`}>
      <td colSpan={6}>
        <div className="cmp-diff-box">
          <div className="cmp-diff-head">
            <strong style={{ fontSize: 12.5 }}>Output JSON diff · {row.name}</strong>
            {diff ? (
              <div className="row wrap" style={{ gap: 6 }}>
                {diff.addedCount > 0 ? (
                  <span className="pill green">+{diff.addedCount} added</span>
                ) : null}
                {diff.removedCount > 0 ? (
                  <span className="pill red">−{diff.removedCount} removed</span>
                ) : null}
                {diff.changedCount > 0 ? (
                  <span className="pill amber">~{diff.changedCount} changed</span>
                ) : null}
                {diff.entries.length === 0 ? <span className="pill">No changes</span> : null}
              </div>
            ) : null}
            <span className="sp" />
            <button
              type="button"
              className="btn sm ghost"
              onClick={() => setShowRaw((prev) => !prev)}
            >
              {showRaw ? "Show diff" : "Show raw JSON"}
            </button>
          </div>
          {loading ? (
            <p className="faint" style={{ fontSize: 12 }}>
              Loading node outputs…
            </p>
          ) : error ? (
            <p className="muted" style={{ fontSize: 12 }}>
              Could not load output JSON: {classifyError(error).message}
            </p>
          ) : showRaw ? (
            <div className="cmp-raw-grid">
              <div className="cmp-raw-col">
                <span className="faint" style={{ fontSize: 11.5 }}>
                  Run #{runNumberA} (Baseline)
                </span>
                <pre className="code">{valA === undefined ? "—" : jsonText(valA)}</pre>
              </div>
              <div className="cmp-raw-col">
                <span className="faint" style={{ fontSize: 11.5 }}>
                  Run #{runNumberB} (Comparison)
                </span>
                <pre className="code">{valB === undefined ? "—" : jsonText(valB)}</pre>
              </div>
            </div>
          ) : diff ? (
            <JsonDiffList diff={diff} testId={`compare-diff-list-${row.path}`} />
          ) : null}
        </div>
      </td>
    </tr>
  );
}

function matchesFilter(row: NodeComparisonRow, filter: NodeFilter): boolean {
  if (filter === "all") return true;
  if (filter === "regressions") {
    return (
      row.statusChange === "regressed" ||
      row.duration.direction === "regressed" ||
      row.costUsd.direction === "regressed"
    );
  }
  if (filter === "outputs") return row.outputChanged;
  // "changed": any meaningful change
  return (
    row.presence !== "both" ||
    row.statusChange !== "same" ||
    row.providerChanged ||
    row.outputChanged ||
    Math.abs(row.duration.pctChange ?? 0) >= 10
  );
}

export function CompareRunsPage() {
  const { pid = "" } = useParams();
  const [params, setParams] = useSearchParams();
  const bootstrap = useBootstrap();
  const runsQuery = useProjectRuns(pid, undefined, undefined, false);
  const runs = useMemo(
    () => runsQuery.data?.pages.flatMap((page) => page.items) ?? [],
    [runsQuery.data],
  );

  const paramA = params.get("a");
  const paramB = params.get("b");

  const resolvedPair = useMemo(() => {
    if (paramA && paramB) return { a: paramA, b: paramB };
    if (paramA && !paramB) {
      return { a: paramA, b: suggestSecondRun(runs, paramA) };
    }
    if (!paramA && paramB) {
      return { a: suggestSecondRun(runs, paramB), b: paramB };
    }
    return suggestInitialPair(runs);
  }, [paramA, paramB, runs]);

  const runIdA = resolvedPair.a;
  const runIdB = resolvedPair.b;

  const queryA = useComparableRun(runIdA);
  const queryB = useComparableRun(runIdB);

  const [nodeFilter, setNodeFilter] = useState<NodeFilter>("all");
  const [expandedPaths, setExpandedPaths] = useState<Record<string, boolean>>({});
  const [autoExpandedKey, setAutoExpandedKey] = useState<string>("");

  const comparison = useMemo(() => {
    if (!queryA.data || !queryB.data) return null;
    return compareRuns(queryA.data, queryB.data);
  }, [queryA.data, queryB.data]);

  // Automatically expand the first substantive node with differing outputs once per pair
  const pairKey = `${runIdA ?? ""}:${runIdB ?? ""}`;
  useEffect(() => {
    if (!comparison || autoExpandedKey === pairKey) return;
    const isWorkNode = (kind: string) => kind !== "start" && kind !== "end" && kind !== "join";
    const candidate =
      comparison.nodes.find(
        (n) => isWorkNode(n.kind) && n.outputChanged && (n.outputIdA || n.outputIdB),
      ) ??
      comparison.nodes.find((n) => n.outputChanged && (n.outputIdA || n.outputIdB)) ??
      comparison.nodes.find((n) => n.kind === "agent" && (n.outputIdA || n.outputIdB));
    if (candidate) {
      setExpandedPaths({ [candidate.path]: true });
    } else {
      setExpandedPaths({});
    }
    setAutoExpandedKey(pairKey);
  }, [comparison, autoExpandedKey, pairKey]);

  const updatePair = (nextA: string | null, nextB: string | null): void => {
    const next = new URLSearchParams(params);
    if (nextA) next.set("a", nextA);
    else next.delete("a");
    if (nextB) next.set("b", nextB);
    else next.delete("b");
    setParams(next, { replace: true });
  };

  const toggleExpand = (path: string): void => {
    setExpandedPaths((prev) => ({ ...prev, [path]: !prev[path] }));
  };

  if (bootstrap.isPending) {
    return (
      <>
        <Topbar crumbs={[{ label: "Projects", to: "/" }, { label: "Compare runs" }]} />
        <div className="content">
          <LoadingState label="Loading project…" />
        </div>
      </>
    );
  }
  const bootFailure = bootstrap.error ? classifyError(bootstrap.error) : null;
  if (bootFailure?.kind === "auth") {
    return (
      <>
        <Topbar crumbs={[{ label: "Projects", to: "/" }, { label: "Compare runs" }]} />
        <div className="content">
          <AuthState />
        </div>
      </>
    );
  }
  if (bootFailure) {
    return (
      <>
        <Topbar crumbs={[{ label: "Projects", to: "/" }, { label: "Compare runs" }]} />
        <div className="content">
          <NetworkError message={bootFailure.message} onRetry={() => void bootstrap.refetch()} />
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

  const filteredNodes = comparison
    ? comparison.nodes.filter((row) => matchesFilter(row, nodeFilter))
    : [];

  const filterCounts = comparison
    ? {
        all: comparison.nodes.length,
        changed: comparison.nodes.filter((n) => matchesFilter(n, "changed")).length,
        regressions: comparison.nodes.filter((n) => matchesFilter(n, "regressions")).length,
        outputs: comparison.nodes.filter((n) => matchesFilter(n, "outputs")).length,
      }
    : { all: 0, changed: 0, regressions: 0, outputs: 0 };

  const bothSelected = runIdA !== null && runIdB !== null;
  const sameRunSelected = bothSelected && runIdA === runIdB;
  const loadError = queryA.error ?? queryB.error;
  const loadingRuns = bothSelected && (queryA.isPending || queryB.isPending) && !loadError;

  return (
    <>
      <Topbar
        crumbs={[
          { label: "Projects", to: "/" },
          { label: project.name, to: `/p/${pid}/runs` },
          { label: "Compare runs" },
        ]}
        actions={
          <Link className="btn sm" to={`/p/${pid}/runs`}>
            Project runs
          </Link>
        }
      />
      <div className="content">
        <div className="page cmp-page" data-testid="compare-runs-page">
          <div className="page-head">
            <div className="grow">
              <div className="row" style={{ gap: 8 }}>
                <GitCompareArrows
                  size={18}
                  className="ic"
                  style={{ color: "var(--accent)" }}
                  aria-hidden="true"
                />
                <h1>Compare runs</h1>
              </div>
              <p>
                Inspect latency, cost, model configuration, and structured output diffs side by
                side.
              </p>
            </div>
          </div>

          {project.missing ? <MissingProjectBanner projectName={project.name} /> : null}

          {/* Run selectors */}
          <div className="cmp-picker" data-testid="compare-picker">
            <div className="cmp-picker-side">
              <div className="cmp-picker-head">
                <label htmlFor="compare-select-a" className="cmp-side-tag">
                  <span className="cmp-dot cmp-dot-a" aria-hidden="true" />
                  Baseline (Run A)
                </label>
                {runIdA ? (
                  <Link className="cmp-open-link" to={`/p/${pid}/r/${runIdA}`}>
                    Open run
                    <ExternalLink size={11} aria-hidden="true" />
                  </Link>
                ) : null}
              </div>
              <select
                id="compare-select-a"
                className="input"
                aria-label="Baseline run (Run A)"
                data-testid="compare-select-a"
                value={runIdA ?? ""}
                onChange={(e) => updatePair(e.target.value || null, runIdB)}
              >
                <option value="">Select baseline run…</option>
                {runs.map((run) => (
                  <option key={run.id} value={run.id}>
                    {formatRunOption(run)}
                  </option>
                ))}
                {runIdA && !runs.some((r) => r.id === runIdA) ? (
                  <option value={runIdA}>Run {runIdA}</option>
                ) : null}
              </select>
            </div>

            <button
              type="button"
              className="btn cmp-swap-btn"
              data-testid="compare-swap-btn"
              disabled={!runIdA && !runIdB}
              title="Swap baseline and comparison runs"
              aria-label="Swap Run A and Run B"
              onClick={() => updatePair(runIdB, runIdA)}
            >
              <ArrowLeftRight size={14} aria-hidden="true" />
              Swap
            </button>

            <div className="cmp-picker-side">
              <div className="cmp-picker-head">
                <label htmlFor="compare-select-b" className="cmp-side-tag">
                  <span className="cmp-dot cmp-dot-b" aria-hidden="true" />
                  Comparison (Run B)
                </label>
                {runIdB ? (
                  <Link className="cmp-open-link" to={`/p/${pid}/r/${runIdB}`}>
                    Open run
                    <ExternalLink size={11} aria-hidden="true" />
                  </Link>
                ) : null}
              </div>
              <select
                id="compare-select-b"
                className="input"
                aria-label="Comparison run (Run B)"
                data-testid="compare-select-b"
                value={runIdB ?? ""}
                onChange={(e) => updatePair(runIdA, e.target.value || null)}
              >
                <option value="">Select comparison run…</option>
                {runs.map((run) => (
                  <option key={run.id} value={run.id}>
                    {formatRunOption(run)}
                  </option>
                ))}
                {runIdB && !runs.some((r) => r.id === runIdB) ? (
                  <option value={runIdB}>Run {runIdB}</option>
                ) : null}
              </select>
            </div>
          </div>

          <div className="stack" style={{ marginTop: 16 }}>
            {runsQuery.isPending && !bothSelected ? (
              <div className="card">
                <LoadingState label="Loading project runs…" />
              </div>
            ) : !bothSelected ? (
              <div className="card" data-testid="compare-empty">
                <EmptyState
                  title="Select two runs to compare"
                  message={
                    runs.length < 2
                      ? "This project needs at least two runs before you can compare execution metrics and outputs."
                      : "Choose a Baseline (Run A) and Comparison (Run B) above to view deltas."
                  }
                />
              </div>
            ) : loadError ? (
              <NetworkError
                message={classifyError(loadError).message}
                onRetry={() => {
                  void queryA.refetch();
                  void queryB.refetch();
                }}
              />
            ) : loadingRuns || !comparison ? (
              <div className="card">
                <LoadingState label="Loading run details and events…" />
              </div>
            ) : (
              <>
                {sameRunSelected ? (
                  <div className="note" role="status">
                    <Info size={15} className="ic" aria-hidden="true" />
                    <span>
                      Run A and Run B point to the same run (#{comparison.a.runNumber}). Pick a
                      different run to inspect deltas.
                    </span>
                  </div>
                ) : null}

                {!comparison.sameWorkflow ? (
                  <div className="note amber" role="status">
                    <Info size={15} className="ic" aria-hidden="true" />
                    <span>
                      Comparing different workflows: <b>{comparison.a.workflowName}</b> vs{" "}
                      <b>{comparison.b.workflowName}</b>. Steps are aligned by path.
                    </span>
                  </div>
                ) : null}

                {/* Headline deltas */}
                <div className="cmp-kpis" data-testid="compare-headlines">
                  <div className="cmp-kpi">
                    <span className="cmp-kpi-label">Status (A → B)</span>
                    <div className="cmp-status-pair">
                      <StatusPill status={comparison.a.status} testId="compare-status-a" />
                      <ArrowRight size={12} className="ic faint" aria-hidden="true" />
                      <StatusPill status={comparison.b.status} testId="compare-status-b" />
                    </div>
                    <span className="cmp-kpi-sub">
                      #{comparison.a.runNumber} ({formatTime(comparison.a.startedAt)}) vs #
                      {comparison.b.runNumber} ({formatTime(comparison.b.startedAt)})
                    </span>
                  </div>

                  <div className="cmp-kpi">
                    <span className="cmp-kpi-label">Wall duration</span>
                    <div className="cmp-kpi-main">
                      <span className="cmp-kpi-val">
                        {formatDurationCompact(comparison.b.wallMs)}
                      </span>
                      <DeltaBadge
                        metric={comparison.wallDuration}
                        formatted={formatSignedDuration(comparison.wallDuration.delta)}
                        testId="compare-delta-wall"
                      />
                    </div>
                    <span className="cmp-kpi-sub">
                      Baseline: {formatDurationCompact(comparison.a.wallMs)}
                    </span>
                  </div>

                  <div className="cmp-kpi">
                    <span className="cmp-kpi-label">Active time</span>
                    <div className="cmp-kpi-main">
                      <span className="cmp-kpi-val">
                        {formatDurationCompact(comparison.b.activeMs)}
                      </span>
                      <DeltaBadge
                        metric={comparison.activeDuration}
                        formatted={formatSignedDuration(comparison.activeDuration.delta)}
                        testId="compare-delta-active"
                      />
                    </div>
                    <span className="cmp-kpi-sub">
                      Baseline: {formatDurationCompact(comparison.a.activeMs)}
                    </span>
                  </div>

                  <div className="cmp-kpi">
                    <span className="cmp-kpi-label">Total cost</span>
                    <div className="cmp-kpi-main">
                      <span className="cmp-kpi-val">{formatCost(comparison.b.costUsd)}</span>
                      <DeltaBadge
                        metric={comparison.costUsd}
                        formatted={formatSignedCost(comparison.costUsd.delta)}
                        testId="compare-delta-cost"
                      />
                    </div>
                    <span className="cmp-kpi-sub">
                      Baseline: {formatCost(comparison.a.costUsd)}
                    </span>
                  </div>

                  <div className="cmp-kpi">
                    <span className="cmp-kpi-label">Total tokens</span>
                    <div className="cmp-kpi-main">
                      <span className="cmp-kpi-val">{formatTokens(comparison.b.tokens)}</span>
                      <DeltaBadge
                        metric={comparison.tokens}
                        formatted={formatSignedTokens(comparison.tokens.delta)}
                        testId="compare-delta-tokens"
                      />
                    </div>
                    <span className="cmp-kpi-sub">
                      Baseline: {formatTokens(comparison.a.tokens)}
                    </span>
                  </div>
                </div>

                {/* Input parameter differences */}
                {comparison.paramDiff.entries.length > 0 ? (
                  <div className="card" data-testid="compare-params-card">
                    <div className="card-head">
                      <span>Input parameter differences</span>
                      <span className="pill amber">
                        {comparison.paramDiff.entries.length} changed
                      </span>
                    </div>
                    <div className="card-body">
                      <JsonDiffList diff={comparison.paramDiff} testId="compare-params-diff" />
                    </div>
                  </div>
                ) : null}

                {/* Per-node alignment table */}
                <div className="card">
                  <div className="card-head" style={{ flexWrap: "wrap" }}>
                    <span>Step-by-step comparison</span>
                    <span className="faint" style={{ fontSize: 12, fontWeight: 400 }}>
                      {comparison.summary.totalNodes} steps
                      {comparison.summary.regressions > 0
                        ? ` · ${comparison.summary.regressions} regressed`
                        : ""}
                      {comparison.summary.improvements > 0
                        ? ` · ${comparison.summary.improvements} improved`
                        : ""}
                      {comparison.summary.outputChanges > 0
                        ? ` · ${comparison.summary.outputChanges} output diffs`
                        : ""}
                    </span>
                    <span className="sp" />
                    <fieldset className="filters" style={{ margin: 0 }}>
                      <legend className="sr-only">Filter comparison steps</legend>
                      {(
                        [
                          { id: "all", label: "All", count: filterCounts.all },
                          { id: "changed", label: "Changed", count: filterCounts.changed },
                          {
                            id: "regressions",
                            label: "Regressions",
                            count: filterCounts.regressions,
                          },
                          { id: "outputs", label: "Output diffs", count: filterCounts.outputs },
                        ] as const
                      ).map((item) => (
                        <button
                          key={item.id}
                          type="button"
                          className={`chip${nodeFilter === item.id ? " on" : ""}`}
                          aria-pressed={nodeFilter === item.id}
                          data-testid={`compare-filter-${item.id}`}
                          onClick={() => setNodeFilter(item.id)}
                        >
                          {item.label}
                          <span className="tl-chip-count">{item.count}</span>
                        </button>
                      ))}
                    </fieldset>
                  </div>

                  <div className="cmp-table-wrap">
                    <table className="table cmp-table" data-testid="compare-nodes-table">
                      <thead>
                        <tr>
                          <th>Step</th>
                          <th>Status (A → B)</th>
                          <th>Provider / Model</th>
                          <th>Duration (A vs B)</th>
                          <th>Cost &amp; Tokens</th>
                          <th>Output</th>
                        </tr>
                      </thead>
                      <tbody>
                        {filteredNodes.length === 0 ? (
                          <tr>
                            <td colSpan={6} className="empty">
                              No steps match this filter.
                            </td>
                          </tr>
                        ) : (
                          filteredNodes.map((row) => {
                            const hasOutputs = row.outputIdA !== null || row.outputIdB !== null;
                            const isExpanded = Boolean(expandedPaths[row.path]);
                            const durMax = Math.max(1, comparison.maxNodeDurationMs);
                            const barWidthA =
                              row.duration.a !== null
                                ? Math.max(2, (row.duration.a / durMax) * 100)
                                : 0;
                            const barWidthB =
                              row.duration.b !== null
                                ? Math.max(2, (row.duration.b / durMax) * 100)
                                : 0;

                            return (
                              <Fragment key={row.path}>
                                <tr
                                  className={[
                                    "cmp-node-row",
                                    row.statusChange === "regressed" ? "is-regressed" : "",
                                    row.statusChange === "improved" ? "is-improved" : "",
                                    row.presence === "only_b" ? "is-added" : "",
                                    row.presence === "only_a" ? "is-removed" : "",
                                  ]
                                    .filter(Boolean)
                                    .join(" ")}
                                  data-testid={`compare-node-${row.path}`}
                                  data-status-change={row.statusChange}
                                >
                                  <td>
                                    <div className="cmp-step-cell">
                                      {hasOutputs ? (
                                        <button
                                          type="button"
                                          className="cmp-expand-btn"
                                          aria-expanded={isExpanded}
                                          aria-label={`${isExpanded ? "Collapse" : "Expand"} output diff for ${row.name}`}
                                          data-testid={`compare-expand-${row.path}`}
                                          onClick={() => toggleExpand(row.path)}
                                        >
                                          {isExpanded ? (
                                            <ChevronDown size={14} aria-hidden="true" />
                                          ) : (
                                            <ChevronRight size={14} aria-hidden="true" />
                                          )}
                                        </button>
                                      ) : (
                                        <span className="cmp-expand-spacer" aria-hidden="true" />
                                      )}
                                      <div className="grow" style={{ minWidth: 0 }}>
                                        <div className="cmp-step-title">
                                          <KindIcon kind={row.kind} />
                                          <span className="cmp-step-name">{row.name}</span>
                                          {row.presence === "only_b" ? (
                                            <span className="pill accent">Added in B</span>
                                          ) : row.presence === "only_a" ? (
                                            <span className="pill amber">Removed in B</span>
                                          ) : null}
                                        </div>
                                        {row.path !== row.name ? (
                                          <div className="cmp-step-path">{row.path}</div>
                                        ) : null}
                                      </div>
                                    </div>
                                  </td>

                                  <td>
                                    <div className="col" style={{ gap: 4 }}>
                                      <div className="cmp-status-inline">
                                        {row.statusA ? (
                                          <StatusPill status={row.statusA} />
                                        ) : (
                                          <span className="pill">Absent</span>
                                        )}
                                        <ArrowRight
                                          size={11}
                                          className="ic faint"
                                          aria-hidden="true"
                                        />
                                        {row.statusB ? (
                                          <StatusPill status={row.statusB} />
                                        ) : (
                                          <span className="pill">Absent</span>
                                        )}
                                      </div>
                                      {row.statusChange === "regressed" ? (
                                        <span className="cmp-delta regressed">Regressed</span>
                                      ) : row.statusChange === "improved" ? (
                                        <span className="cmp-delta improved">Improved</span>
                                      ) : null}
                                    </div>
                                  </td>

                                  <td>
                                    <div className="cmp-provider-stack">
                                      <ProviderLine
                                        sideLabel="A"
                                        refVal={row.providerA}
                                        changed={false}
                                      />
                                      <ProviderLine
                                        sideLabel="B"
                                        refVal={row.providerB}
                                        changed={row.providerChanged}
                                      />
                                    </div>
                                  </td>

                                  <td>
                                    <div className="cmp-dur-cell">
                                      <div className="cmp-bar-row">
                                        <span className="cmp-side-key">A</span>
                                        <span className="cmp-mini-track">
                                          {row.duration.a !== null ? (
                                            <span
                                              className="cmp-mini-bar bar-a"
                                              style={{ display: "block", width: `${barWidthA}%` }}
                                            />
                                          ) : null}
                                        </span>
                                        <span className="cmp-bar-val">
                                          {formatDurationCompact(row.duration.a)}
                                        </span>
                                      </div>
                                      <div className="cmp-bar-row">
                                        <span className="cmp-side-key">B</span>
                                        <span className="cmp-mini-track">
                                          {row.duration.b !== null ? (
                                            <span
                                              className={`cmp-mini-bar bar-b ${row.duration.direction}`}
                                              style={{ display: "block", width: `${barWidthB}%` }}
                                            />
                                          ) : null}
                                        </span>
                                        <span className="cmp-bar-val">
                                          {formatDurationCompact(row.duration.b)}
                                        </span>
                                      </div>
                                      {row.duration.delta !== null ? (
                                        <div>
                                          <DeltaBadge
                                            metric={row.duration}
                                            formatted={formatSignedDuration(row.duration.delta)}
                                          />
                                        </div>
                                      ) : null}
                                    </div>
                                  </td>

                                  <td>
                                    <div className="cmp-cost-cell">
                                      <span>
                                        {formatCost(row.costUsd.a)} → {formatCost(row.costUsd.b)}
                                      </span>
                                      <span className="cmp-cost-tokens">
                                        {formatTokens(row.tokens.a)} → {formatTokens(row.tokens.b)}{" "}
                                        tok
                                      </span>
                                      {row.costUsd.delta !== null &&
                                      Math.abs(row.costUsd.delta) >= 0.0001 ? (
                                        <div>
                                          <DeltaBadge
                                            metric={row.costUsd}
                                            formatted={formatSignedCost(row.costUsd.delta)}
                                          />
                                        </div>
                                      ) : null}
                                    </div>
                                  </td>

                                  <td>
                                    {hasOutputs ? (
                                      <button
                                        type="button"
                                        className={`chip${row.outputChanged ? " on" : ""}`}
                                        aria-expanded={isExpanded}
                                        onClick={() => toggleExpand(row.path)}
                                      >
                                        {row.outputChanged ? "Changed" : "Identical"}
                                      </button>
                                    ) : (
                                      <span className="faint">—</span>
                                    )}
                                  </td>
                                </tr>
                                {hasOutputs && isExpanded ? (
                                  <NodeOutputDiffRow
                                    runIdA={comparison.a.runId}
                                    runIdB={comparison.b.runId}
                                    runNumberA={comparison.a.runNumber}
                                    runNumberB={comparison.b.runNumber}
                                    row={row}
                                  />
                                ) : null}
                              </Fragment>
                            );
                          })
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>
              </>
            )}
          </div>
        </div>
      </div>
    </>
  );
}
