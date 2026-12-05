import type { EventEnvelope, RunView } from "@devchestra/core";
import {
  Bot,
  CheckCircle2,
  Circle,
  Clock3,
  Files,
  Flag,
  Flame,
  GitBranch,
  GitMerge,
  ListOrdered,
  LoaderCircle,
  OctagonX,
  PauseCircle,
  Play,
  Repeat,
  ShieldCheck,
  TerminalSquare,
  TriangleAlert,
  Zap,
} from "lucide-react";
import { useMemo, useState } from "react";
import { formatCost, formatDurationCompact, formatTokens } from "../ui/format.js";
import { statusLabel } from "../ui/StatusPill.js";
import type { WorkflowSnapshot } from "./RunCanvas.js";
import {
  deriveTimeline,
  type TimelineModel,
  type TimelineSegment,
  type TimelineSpan,
} from "./timelineModel.js";

export type TimelineFilter = "all" | "slowest" | "failed" | "critical";

const FILTERS: { value: TimelineFilter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "critical", label: "Critical path" },
  { value: "slowest", label: "Slowest" },
  { value: "failed", label: "Failed" },
];

function KindIcon({ kind }: { kind: string }) {
  if (kind === "start") return <Play size={12} className="ic" aria-hidden="true" />;
  if (kind === "agent") return <Bot size={12} className="ic" aria-hidden="true" />;
  if (kind === "shell") return <TerminalSquare size={12} className="ic" aria-hidden="true" />;
  if (kind === "gate") return <GitBranch size={12} className="ic" aria-hidden="true" />;
  if (kind === "join") return <GitMerge size={12} className="ic" aria-hidden="true" />;
  if (kind === "approval") return <ShieldCheck size={12} className="ic" aria-hidden="true" />;
  if (kind === "loop") return <Repeat size={12} className="ic" aria-hidden="true" />;
  if (kind === "foreach" || kind === "map")
    return <ListOrdered size={12} className="ic" aria-hidden="true" />;
  if (kind === "workflow") return <Files size={12} className="ic" aria-hidden="true" />;
  return <Flag size={12} className="ic" aria-hidden="true" />;
}

function SpanStatusGlyph({ status }: { status: string }) {
  if (status === "succeeded")
    return <CheckCircle2 size={11} className="ic status-icon succeeded" aria-hidden="true" />;
  if (status === "failed" || status === "rejected")
    return <OctagonX size={11} className="ic status-icon failed" aria-hidden="true" />;
  if (status === "running" || status === "validating")
    return <LoaderCircle size={11} className="ic status-icon running spin" aria-hidden="true" />;
  if (status === "waiting_approval" || status === "waiting_quota" || status === "paused")
    return <PauseCircle size={11} className="ic status-icon waiting" aria-hidden="true" />;
  if (status === "interrupted")
    return <TriangleAlert size={11} className="ic status-icon waiting" aria-hidden="true" />;
  return <Circle size={11} className="ic status-icon idle" aria-hidden="true" />;
}

function statusBarClass(status: string): string {
  if (status === "succeeded") return "tone-green";
  if (status === "failed" || status === "rejected") return "tone-red";
  if (status === "running" || status === "validating") return "tone-blue";
  if (status === "waiting_approval" || status === "waiting_quota" || status === "interrupted")
    return "tone-amber";
  return "tone-muted";
}

function isFailedSpan(span: TimelineSpan): boolean {
  return span.status === "failed" || span.status === "rejected" || span.status === "interrupted";
}

function filterSpans(
  spans: readonly TimelineSpan[],
  filter: TimelineFilter,
  timeline: TimelineModel,
): TimelineSpan[] {
  if (filter === "all") return [...spans];
  if (filter === "critical") return spans.filter((s) => s.isCriticalPath);
  if (filter === "failed") return spans.filter(isFailedSpan);
  // "slowest": show the slowest span(s), ranked descending by duration (top 3 or >= 25% of max)
  const maxDur = timeline.slowestSpan?.durationMs ?? 0;
  if (maxDur <= 0) return [];
  const threshold = maxDur * 0.25;
  return spans
    .filter((s) => !s.isContainer && (s.isSlowest || s.durationMs >= threshold))
    .sort((a, b) => b.durationMs - a.durationMs);
}

function segmentClass(segment: TimelineSegment, status: string): string {
  if (segment.kind === "waiting_approval") return "tl-seg tl-seg-approval";
  if (segment.kind === "waiting_quota") return "tl-seg tl-seg-quota";
  if (segment.kind === "queued") return "tl-seg tl-seg-queued";
  return `tl-seg tl-seg-active ${statusBarClass(status)}`;
}

function spanTitle(span: TimelineSpan): string {
  const parts = [
    `${span.name}${span.scopeBadge ? ` (${span.scopeBadge})` : ""}`,
    `Status: ${statusLabel(span.status)}`,
    `Duration: ${formatDurationCompact(span.durationMs)}`,
  ];
  if (span.activeMs > 0 && span.waitMs > 0) {
    parts.push(`Active: ${formatDurationCompact(span.activeMs)}`);
  }
  if (span.approvalWaitMs > 0) {
    parts.push(`Approval wait: ${formatDurationCompact(span.approvalWaitMs)}`);
  }
  if (span.quotaWaitMs > 0) {
    parts.push(`Quota wait: ${formatDurationCompact(span.quotaWaitMs)}`);
  }
  if (span.costUsd > 0) {
    parts.push(`Cost: ${formatCost(span.costUsd)}`);
  }
  if (span.tokensIn + span.tokensOut > 0) {
    parts.push(`Tokens: ${formatTokens(span.tokensIn + span.tokensOut)}`);
  }
  if (span.cli || span.model) {
    parts.push(`Model: ${[span.cli, span.model].filter(Boolean).join(" / ")}`);
  }
  if (span.isCriticalPath) parts.push("On critical path");
  return parts.join(" · ");
}

function formatTick(ms: number): string {
  if (ms <= 0) return "0s";
  return formatDurationCompact(ms);
}

export function TimelinePanel({
  events,
  view,
  snapshot,
  selectedPath,
  upTo,
  isReplay,
  onSelectPath,
}: {
  events: readonly EventEnvelope[];
  view: RunView;
  snapshot: WorkflowSnapshot | null;
  selectedPath: string | null;
  upTo?: number | null;
  isReplay: boolean;
  onSelectPath: (path: string) => void;
}) {
  const [filter, setFilter] = useState<TimelineFilter>("all");

  const timeline = useMemo(
    () =>
      deriveTimeline({
        events,
        view,
        snapshot,
        upTo: upTo ?? (isReplay ? view.lastEventId : null),
        isReplay,
      }),
    [events, view, snapshot, upTo, isReplay],
  );

  const visibleSpans = useMemo(
    () => filterSpans(timeline.spans, filter, timeline),
    [timeline, filter],
  );

  const counts = useMemo(() => {
    let failed = 0;
    let critical = 0;
    for (const span of timeline.spans) {
      if (isFailedSpan(span)) failed += 1;
      if (span.isCriticalPath) critical += 1;
    }
    const slowestCount = filterSpans(timeline.spans, "slowest", timeline).length;
    return {
      all: timeline.spans.length,
      critical,
      slowest: slowestCount,
      failed,
    };
  }, [timeline]);

  const hasWaitSegments = useMemo(
    () => timeline.spans.some((s) => s.approvalWaitMs > 0 || s.quotaWaitMs > 0),
    [timeline.spans],
  );

  const ticks = [0, 0.25, 0.5, 0.75, 1].map((ratio) => ({
    ratio,
    label: formatTick(timeline.scaleDurationMs * ratio),
  }));

  const slowest = timeline.slowestSpan;

  return (
    <div className="tl-panel" data-testid="timeline-panel">
      {/* Summary metrics strip */}
      <div className="tl-summary" data-testid="timeline-summary">
        <div className="tl-stat">
          <span className="tl-stat-label">Wall duration</span>
          <span className="tl-stat-val" data-testid="tl-wall-duration">
            {formatDurationCompact(timeline.totalWallMs)}
          </span>
        </div>
        <div className="tl-stat">
          <span className="tl-stat-label">Active time</span>
          <span className="tl-stat-val" data-testid="tl-active-time">
            {formatDurationCompact(timeline.totalActiveMs)}
          </span>
        </div>
        <div className="tl-stat">
          <span className="tl-stat-label">Parallelism</span>
          <span className="tl-stat-val" data-testid="tl-parallelism">
            {timeline.parallelismFactor > 0 ? `${timeline.parallelismFactor.toFixed(2)}×` : "—"}
          </span>
        </div>
        <div className="tl-stat">
          <span className="tl-stat-label">Total cost</span>
          <span className="tl-stat-val" data-testid="tl-total-cost">
            {formatCost(timeline.totalCostUsd)}
          </span>
        </div>
      </div>

      {/* Slowest step pill + critical path callout */}
      {slowest ? (
        <div className="tl-highlights">
          <button
            type="button"
            className="tl-slowest-pill"
            data-testid="tl-slowest-pill"
            onClick={() => onSelectPath(slowest.path)}
            title={`Jump to slowest step: ${slowest.name}`}
          >
            <Flame size={12} className="ic" aria-hidden="true" />
            <span className="tl-slowest-k">Slowest</span>
            <span className="tl-slowest-name">{slowest.name}</span>
            <span className="tl-slowest-v">{formatDurationCompact(slowest.durationMs)}</span>
          </button>
          {timeline.criticalPathIds.length > 0 ? (
            <span className="tl-cp-summary" data-testid="tl-critical-summary">
              <Zap size={11} className="ic" aria-hidden="true" />
              Critical path: {timeline.criticalPathIds.length}{" "}
              {timeline.criticalPathIds.length === 1 ? "step" : "steps"} ·{" "}
              {formatDurationCompact(timeline.criticalPathMs)}
            </span>
          ) : null}
        </div>
      ) : null}

      {/* Filter chips */}
      <fieldset className="filters tl-filters">
        <legend className="sr-only">Timeline filters</legend>
        {FILTERS.map((item) => {
          const count = counts[item.value];
          return (
            <button
              key={item.value}
              type="button"
              className={`chip${filter === item.value ? " on" : ""}`}
              aria-pressed={filter === item.value}
              data-testid={`tl-filter-${item.value}`}
              onClick={() => setFilter(item.value)}
            >
              {item.label}
              <span className="tl-chip-count">{count}</span>
            </button>
          );
        })}
        {hasWaitSegments ? (
          <span className="tl-legend" title="Hatched bar indicates approval or quota wait">
            <span className="tl-legend-swatch" aria-hidden="true" />
            <span>Wait</span>
          </span>
        ) : null}
      </fieldset>

      {timeline.spans.length === 0 ? (
        <p className="empty" data-testid="timeline-empty">
          No step timings recorded yet.
        </p>
      ) : visibleSpans.length === 0 ? (
        <p className="empty" data-testid="timeline-filter-empty">
          No steps match the "{FILTERS.find((f) => f.value === filter)?.label}" filter.
        </p>
      ) : (
        <section className="tl-table" aria-label="Execution waterfall">
          {/* Calibrated time ruler */}
          <div className="tl-ruler-row" aria-hidden="true">
            <div className="tl-col-node tl-ruler-heading">Step</div>
            <div className="tl-col-track tl-ruler-track">
              {ticks.map((tick) => (
                <span
                  key={tick.ratio}
                  className={`tl-tick${tick.ratio === 0 ? " start" : tick.ratio === 1 ? " end" : ""}`}
                  style={{ left: `${tick.ratio * 100}%` }}
                >
                  {tick.label}
                </span>
              ))}
              {timeline.playheadPct !== null ? (
                <span
                  className="tl-playhead-tag"
                  style={{ left: `${timeline.playheadPct}%` }}
                  data-testid="timeline-playhead-label"
                >
                  <Clock3 size={10} className="ic" aria-hidden="true" />
                  {formatDurationCompact(timeline.totalWallMs)}
                </span>
              ) : null}
            </div>
          </div>

          {/* Waterfall body */}
          <div className="tl-rows" data-testid="timeline-rows">
            {visibleSpans.map((span) => {
              const isSelected = selectedPath === span.path;
              const endPct = Math.min(100, span.offsetPct + span.widthPct);
              const labelInside = span.widthPct >= 34;
              const labelLeft = !labelInside && endPct > 74;
              const metaLabel =
                span.costUsd > 0
                  ? `${formatDurationCompact(span.durationMs)} · ${formatCost(span.costUsd)}`
                  : formatDurationCompact(span.durationMs);

              return (
                <button
                  key={span.path}
                  type="button"
                  className={[
                    "tl-row",
                    isSelected ? "selected" : "",
                    span.isCriticalPath ? "critical" : "",
                    span.isContainer ? "container" : "",
                  ]
                    .filter(Boolean)
                    .join(" ")}
                  data-testid={`timeline-row-${span.path}`}
                  data-critical={span.isCriticalPath ? "true" : "false"}
                  data-status={span.status}
                  aria-pressed={isSelected}
                  title={spanTitle(span)}
                  onClick={() => onSelectPath(span.path)}
                >
                  <span
                    className="tl-col-node tl-node-cell"
                    style={span.depth > 0 ? { paddingLeft: 8 + span.depth * 14 } : undefined}
                  >
                    <SpanStatusGlyph status={span.status} />
                    <span className="tl-kind-ic">
                      <KindIcon kind={span.kind} />
                    </span>
                    <span className="tl-node-name">{span.name}</span>
                    {span.scopeBadge ? (
                      <span className="tl-scope-badge">{span.scopeBadge}</span>
                    ) : null}
                    {span.isCriticalPath ? (
                      <span className="tl-cp-badge" title="On critical path">
                        CP
                      </span>
                    ) : null}
                  </span>

                  <span className="tl-col-track tl-bar-track">
                    {/* Vertical 25/50/75% guide lines */}
                    <span className="tl-gridline" style={{ left: "25%" }} aria-hidden="true" />
                    <span className="tl-gridline" style={{ left: "50%" }} aria-hidden="true" />
                    <span className="tl-gridline" style={{ left: "75%" }} aria-hidden="true" />

                    {/* Bar segments */}
                    {span.segments.map((seg, idx) => (
                      <span
                        key={`${seg.kind}:${seg.startMs}:${seg.endMs}`}
                        className={`${segmentClass(seg, span.status)}${span.isCriticalPath && seg.kind === "active" ? " is-cp" : ""}${span.clippedAtPlayhead && idx === span.segments.length - 1 ? " is-clipped" : ""}`}
                        style={{
                          left: `${seg.offsetPct}%`,
                          width: `max(${seg.widthPct}%, ${seg.kind === "queued" ? 2 : 4}px)`,
                        }}
                        data-segment-kind={seg.kind}
                      />
                    ))}

                    {/* Duration + cost readout */}
                    <span
                      className={`tl-bar-label${labelInside ? " inside" : labelLeft ? " before" : " after"}`}
                      style={
                        labelInside
                          ? {
                              left: `${span.offsetPct + 1}%`,
                              maxWidth: `${Math.max(0, span.widthPct - 2)}%`,
                            }
                          : labelLeft
                            ? { right: `${Math.max(0, 100 - span.offsetPct) + 1.5}%` }
                            : { left: `calc(${endPct}% + 6px)` }
                      }
                    >
                      {metaLabel}
                    </span>

                    {/* Replay playhead vertical marker */}
                    {timeline.playheadPct !== null ? (
                      <span
                        className="tl-playhead"
                        style={{ left: `${timeline.playheadPct}%` }}
                        aria-hidden="true"
                      />
                    ) : null}
                  </span>
                </button>
              );
            })}
            {timeline.playheadPct !== null ? (
              <div
                className="sr-only"
                data-testid="timeline-playhead"
                data-playhead-pct={timeline.playheadPct.toFixed(2)}
              >
                Replay playhead at {formatDurationCompact(timeline.totalWallMs)}
              </div>
            ) : null}
          </div>
        </section>
      )}
    </div>
  );
}
