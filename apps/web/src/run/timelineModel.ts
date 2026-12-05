import {
  type EventEnvelope,
  type ExecStatus,
  type ExecView,
  type NodeKind,
  parsePath,
  type RunView,
} from "@devchestra/core";
import type { WorkflowSnapshot } from "./RunCanvas.js";

export type TimelineSegmentKind = "active" | "waiting_approval" | "waiting_quota" | "queued";

export interface TimelineSegment {
  kind: TimelineSegmentKind;
  startMs: number;
  endMs: number;
  durationMs: number;
  /** Left offset within the full timeline scale, in [0, 100]. */
  offsetPct: number;
  /** Width within the full timeline scale, in [0, 100]. */
  widthPct: number;
}

export interface TimelineSpan {
  path: string;
  nodeId: string;
  name: string;
  kind: NodeKind | string;
  status: ExecStatus | string;
  depth: number;
  parentPath: string | null;
  /** Optional loop round or foreach item label, e.g. "Round 2" or "Item #1". */
  scopeBadge: string | null;
  round: number | null;
  index: number | null;
  startMs: number;
  endMs: number;
  offsetMs: number;
  durationMs: number;
  activeMs: number;
  waitMs: number;
  approvalWaitMs: number;
  quotaWaitMs: number;
  queuedWaitMs: number;
  /** Left offset within the timeline ruler, in [0, 100]. */
  offsetPct: number;
  /** Total span width within the timeline ruler, in [0, 100]. */
  widthPct: number;
  segments: TimelineSegment[];
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
  cli: string | null;
  model: string | null;
  attempt: number;
  isCriticalPath: boolean;
  isSlowest: boolean;
  isContainer: boolean;
  /** True when span is actively running at live head or clipped by the replay playhead. */
  inProgress: boolean;
  /** True when the span was truncated at the replay playhead timestamp. */
  clippedAtPlayhead: boolean;
}

export interface TimelineModel {
  spans: TimelineSpan[];
  runStartMs: number;
  runEndMs: number;
  /** Wall duration of the run (or elapsed up to playhead in replay mode). */
  totalWallMs: number;
  /** Full timeline axis duration (keeps full run bounds in replay mode when future events exist). */
  scaleDurationMs: number;
  /** Sum of active execution time across non-container spans. */
  totalActiveMs: number;
  /** Sum of approval/quota/queued wait time across non-container spans. */
  totalWaitMs: number;
  /** Active execution time / wall duration. */
  parallelismFactor: number;
  totalCostUsd: number;
  totalTokens: number;
  slowestSpan: TimelineSpan | null;
  criticalPathIds: string[];
  criticalPathMs: number;
  isReplay: boolean;
  playheadMs: number | null;
  playheadPct: number | null;
}

export interface DeriveTimelineInput {
  events: readonly EventEnvelope[];
  view: RunView;
  snapshot: WorkflowSnapshot | null;
  /** Ceiling event id (defaults to view.lastEventId when in replay, or all events). */
  upTo?: number | null;
  isReplay?: boolean;
  /** Optional wall-clock reference for in-progress runs when live. */
  nowMs?: number;
}

interface SnapshotNodeMeta {
  id: string;
  name: string;
  type: string;
  cli?: string;
  model?: string;
}

interface RawSegment {
  kind: TimelineSegmentKind;
  startMs: number;
  endMs: number | null;
}

interface SpanAccumulator {
  path: string;
  nodeId: string;
  kind: string | null;
  status: string;
  attempt: number;
  cli: string | null;
  model: string | null;
  firstTs: number | null;
  lastTs: number | null;
  startedAt: number | null;
  endedAt: number | null;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
  segments: RawSegment[];
  openSegment: RawSegment | null;
  approvalOpenAt: number | null;
}

function parseTs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function collectSnapshotNodes(
  nodes: readonly NonNullable<WorkflowSnapshot["graph"]["nodes"]>[number][],
  out: Map<string, SnapshotNodeMeta>,
  edgesOut: { from: string; to: string }[],
): void {
  for (const node of nodes) {
    out.set(node.id, {
      id: node.id,
      name: node.name || node.id,
      type: node.type,
      ...(node.cli === undefined ? {} : { cli: node.cli }),
      ...(node.model === undefined ? {} : { model: node.model }),
    });
    if (node.body) {
      collectSnapshotNodes(node.body.nodes, out, edgesOut);
      for (const edge of node.body.edges) {
        edgesOut.push({ from: stripPort(edge.from), to: stripPort(edge.to) });
      }
    }
  }
}

function stripPort(endpoint: string): string {
  const dot = endpoint.indexOf(".");
  return dot === -1 ? endpoint : endpoint.slice(0, dot);
}

function isTerminalStatus(status: string): boolean {
  return (
    status === "succeeded" ||
    status === "failed" ||
    status === "rejected" ||
    status === "cancelled" ||
    status === "skipped"
  );
}

function segmentKindForStatus(status: string): TimelineSegmentKind | null {
  if (status === "running" || status === "validating") return "active";
  if (status === "waiting_approval") return "waiting_approval";
  if (status === "waiting_quota") return "waiting_quota";
  if (status === "ready") return "queued";
  return null;
}

function closeOpenSegment(acc: SpanAccumulator, atMs: number): void {
  if (acc.openSegment === null) return;
  const endMs = Math.max(acc.openSegment.startMs, atMs);
  acc.openSegment.endMs = endMs;
  acc.segments.push(acc.openSegment);
  acc.openSegment = null;
}

function transitionSegment(
  acc: SpanAccumulator,
  nextKind: TimelineSegmentKind | null,
  atMs: number,
): void {
  if (acc.openSegment !== null) {
    if (acc.openSegment.kind === nextKind) return;
    closeOpenSegment(acc, atMs);
  }
  if (nextKind !== null) {
    acc.openSegment = { kind: nextKind, startMs: atMs, endMs: null };
  }
}

function parsePathInfo(path: string): {
  nodeId: string;
  depth: number;
  parentPath: string | null;
  scopeBadge: string | null;
  round: number | null;
  index: number | null;
} {
  const parsed = parsePath(path);
  if (!parsed.ok || parsed.value.length === 0) {
    const slash = path.lastIndexOf("/");
    const rawLast = slash === -1 ? path : path.slice(slash + 1);
    return {
      nodeId: rawLast || path,
      depth: slash === -1 ? 0 : path.split("/").length - 1,
      parentPath: slash === -1 ? null : path.slice(0, slash),
      scopeBadge: null,
      round: null,
      index: null,
    };
  }
  const segments = parsed.value;
  const last = segments[segments.length - 1];
  const nodeId = last?.node ?? path;
  let round: number | null = null;
  let index: number | null = null;
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const seg = segments[i];
    if (seg?.round !== undefined && round === null) round = seg.round;
    if (seg?.index !== undefined && index === null) index = seg.index;
  }

  let parentPath: string | null = null;
  let depth = 0;
  if (segments.length > 1) {
    // e.g. loop#1/worker -> parent controller is "loop" (depth 1)
    const first = segments[0];
    parentPath = first?.node ?? null;
    depth = segments.length - 1;
  } else if (last && (last.round !== undefined || last.index !== undefined)) {
    parentPath = last.node;
    depth = 1;
  }

  let scopeBadge: string | null = null;
  if (round !== null && index !== null) {
    scopeBadge = `R${round} · #${index + 1}`;
  } else if (round !== null) {
    scopeBadge = `Round ${round}`;
  } else if (index !== null) {
    scopeBadge = `Item #${index + 1}`;
  }

  return { nodeId, depth, parentPath, scopeBadge, round, index };
}

function computeCriticalPath(
  spans: readonly TimelineSpan[],
  edges: readonly { from: string; to: string }[],
): { ids: Set<string>; totalMs: number } {
  // Compute critical path across top-level executable spans (or all spans if none top-level)
  const executed = spans.filter((s) => s.status !== "skipped" && s.status !== "pending");
  if (executed.length === 0) return { ids: new Set(), totalMs: 0 };

  const topLevel = executed.filter((s) => s.depth === 0);
  const candidates = topLevel.length > 0 ? topLevel : executed;
  const byNodeId = new Map<string, TimelineSpan[]>();
  for (const span of candidates) {
    const list = byNodeId.get(span.nodeId) ?? [];
    list.push(span);
    byNodeId.set(span.nodeId, list);
  }

  // Build adjacency predecessors from snapshot graph edges when available
  const graphPreds = new Map<string, Set<string>>();
  let hasMatchingEdges = false;
  for (const edge of edges) {
    if (edge.from === edge.to) continue;
    const fromSpans = byNodeId.get(edge.from);
    const toSpans = byNodeId.get(edge.to);
    if (!fromSpans || !toSpans) continue;
    for (const u of fromSpans) {
      for (const v of toSpans) {
        if (u.path === v.path) continue;
        // Guard against cycles by requiring u to start no later than v (or finish near v start)
        if (u.startMs <= v.startMs + 5) {
          let set = graphPreds.get(v.path);
          if (!set) {
            set = new Set();
            graphPreds.set(v.path, set);
          }
          set.add(u.path);
          hasMatchingEdges = true;
        }
      }
    }
  }

  // Sort candidates chronologically so DP processes predecessors first
  const ordered = [...candidates].sort((a, b) => {
    if (a.startMs !== b.startMs) return a.startMs - b.startMs;
    if (a.endMs !== b.endMs) return a.endMs - b.endMs;
    return a.path.localeCompare(b.path);
  });

  const dp = new Map<string, number>();
  const prev = new Map<string, string | null>();
  const spanByPath = new Map(ordered.map((s) => [s.path, s]));

  for (const span of ordered) {
    let bestPred: string | null = null;
    let bestPredScore = 0;

    if (hasMatchingEdges) {
      const preds = graphPreds.get(span.path);
      if (preds) {
        for (const predPath of preds) {
          const score = dp.get(predPath);
          if (score !== undefined && score > bestPredScore) {
            bestPredScore = score;
            bestPred = predPath;
          }
        }
      }
    } else {
      // Fallback: interval precedence DAG (non-overlapping sequential chain)
      for (const other of ordered) {
        if (other.path === span.path) break;
        if (other.endMs <= span.startMs + 5) {
          const score = dp.get(other.path) ?? 0;
          if (score > bestPredScore) {
            bestPredScore = score;
            bestPred = other.path;
          }
        }
      }
    }

    dp.set(span.path, bestPredScore + span.durationMs);
    prev.set(span.path, bestPred);
  }

  let endPath: string | null = null;
  let maxScore = -1;
  for (const span of ordered) {
    const score = dp.get(span.path) ?? 0;
    if (score > maxScore) {
      maxScore = score;
      endPath = span.path;
    }
  }

  const critical = new Set<string>();
  let cursor = endPath;
  const guard = new Set<string>();
  while (cursor !== null && !guard.has(cursor)) {
    guard.add(cursor);
    critical.add(cursor);
    cursor = prev.get(cursor) ?? null;
  }

  // Propagate critical path highlight into children of critical containers (loops/foreach)
  for (const parentPath of [...critical]) {
    const parent = spanByPath.get(parentPath);
    if (!parent?.isContainer) continue;
    const children = executed.filter((s) => s.parentPath === parentPath);
    if (children.length === 0) continue;
    if (parent.kind === "foreach" || parent.kind === "map") {
      // For parallel foreach/map, the slowest child item dominates the container's wall time
      let slowestChild: TimelineSpan | null = null;
      for (const child of children) {
        if (!slowestChild || child.durationMs > slowestChild.durationMs) {
          slowestChild = child;
        }
      }
      if (slowestChild) critical.add(slowestChild.path);
    } else {
      // For sequential loop rounds, run interval critical path over the loop's children
      const childRes = computeChildChain(children);
      for (const id of childRes) critical.add(id);
    }
  }

  return { ids: critical, totalMs: Math.max(0, maxScore) };
}

function computeChildChain(children: readonly TimelineSpan[]): Set<string> {
  const ordered = [...children].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const dp = new Map<string, number>();
  const prev = new Map<string, string | null>();
  for (const span of ordered) {
    let bestPred: string | null = null;
    let bestScore = 0;
    for (const other of ordered) {
      if (other.path === span.path) break;
      if (other.endMs <= span.startMs + 5) {
        const s = dp.get(other.path) ?? 0;
        if (s > bestScore) {
          bestScore = s;
          bestPred = other.path;
        }
      }
    }
    dp.set(span.path, bestScore + span.durationMs);
    prev.set(span.path, bestPred);
  }
  let endPath: string | null = null;
  let maxScore = -1;
  for (const span of ordered) {
    const score = dp.get(span.path) ?? 0;
    if (score > maxScore) {
      maxScore = score;
      endPath = span.path;
    }
  }
  const result = new Set<string>();
  let cursor = endPath;
  const seen = new Set<string>();
  while (cursor !== null && !seen.has(cursor)) {
    seen.add(cursor);
    result.add(cursor);
    cursor = prev.get(cursor) ?? null;
  }
  return result;
}

function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

/**
 * Pure derivation of an execution waterfall timeline from run events, reduced
 * RunView, and optional WorkflowSnapshot. Supports replay clipping + playhead,
 * approval/quota/queued sub-segments, nested loop/foreach paths, and critical
 * path attribution.
 */
export function deriveTimeline(input: DeriveTimelineInput): TimelineModel {
  const { events, view, snapshot, nowMs } = input;
  const isReplay = input.isReplay ?? false;
  const upTo = input.upTo ?? (isReplay ? view.lastEventId : null);

  const nodeMeta = new Map<string, SnapshotNodeMeta>();
  const graphEdges: { from: string; to: string }[] = [];
  if (snapshot) {
    collectSnapshotNodes(snapshot.graph.nodes, nodeMeta, graphEdges);
    for (const edge of snapshot.graph.edges) {
      graphEdges.push({ from: stripPort(edge.from), to: stripPort(edge.to) });
    }
  }

  // Compute full-run bounds from all events (used as the ruler axis in replay mode)
  let fullMinTs: number | null = null;
  let fullMaxTs: number | null = null;
  for (const event of events) {
    const ts = parseTs(event.ts);
    if (ts === null) continue;
    if (fullMinTs === null || ts < fullMinTs) fullMinTs = ts;
    if (fullMaxTs === null || ts > fullMaxTs) fullMaxTs = ts;
  }

  const scopedEvents = upTo === null ? events : events.filter((event) => event.id <= upTo);

  let runStartFromEvents: number | null = null;
  let runEndFromEvents: number | null = null;
  let playheadMs: number | null = null;
  let firstScopedTs: number | null = null;
  let lastScopedTs: number | null = null;

  const accumulators = new Map<string, SpanAccumulator>();
  const getOrCreate = (path: string, ts: number | null): SpanAccumulator => {
    let acc = accumulators.get(path);
    if (!acc) {
      const info = parsePathInfo(path);
      const meta = nodeMeta.get(info.nodeId);
      acc = {
        path,
        nodeId: info.nodeId,
        kind: meta?.type ?? null,
        status: "pending",
        attempt: 1,
        cli: meta?.cli ?? null,
        model: meta?.model ?? null,
        firstTs: ts,
        lastTs: ts,
        startedAt: null,
        endedAt: null,
        tokensIn: 0,
        tokensOut: 0,
        costUsd: 0,
        segments: [],
        openSegment: null,
        approvalOpenAt: null,
      };
      accumulators.set(path, acc);
    }
    if (ts !== null) {
      if (acc.firstTs === null || ts < acc.firstTs) acc.firstTs = ts;
      if (acc.lastTs === null || ts > acc.lastTs) acc.lastTs = ts;
    }
    return acc;
  };

  for (const event of scopedEvents) {
    const ts = parseTs(event.ts);
    if (ts !== null) {
      if (firstScopedTs === null || ts < firstScopedTs) firstScopedTs = ts;
      if (lastScopedTs === null || ts > lastScopedTs) lastScopedTs = ts;
      if (isReplay) playheadMs = ts;
    }

    if (event.path === "" || event.path === "supervisor") {
      if (event.type === "run.started" && ts !== null && runStartFromEvents === null) {
        runStartFromEvents = ts;
      } else if (
        (event.type === "run.completed" || event.type === "run.cancelled") &&
        ts !== null
      ) {
        runEndFromEvents = ts;
      }
      continue;
    }

    const data = asRecord(event.payload);
    const acc = getOrCreate(event.path, ts);

    switch (event.type) {
      case "node.state": {
        const to = asString(data.to);
        const attempt = asNumber(data.attempt);
        const init = asRecord(data.init);
        const initKind = asString(init.kind);
        if (initKind) acc.kind = initKind;
        if (attempt !== null) acc.attempt = attempt;
        if (to) {
          acc.status = to;
          if (ts !== null) {
            if (
              acc.startedAt === null &&
              (to === "running" ||
                to === "validating" ||
                to === "waiting_approval" ||
                to === "waiting_quota")
            ) {
              acc.startedAt = ts;
            }
            if (isTerminalStatus(to)) {
              acc.endedAt = ts;
              if (acc.startedAt === null) acc.startedAt = acc.firstTs ?? ts;
              closeOpenSegment(acc, ts);
            } else {
              transitionSegment(acc, segmentKindForStatus(to), ts);
            }
          }
        }
        break;
      }
      case "node.attempt.started": {
        const attempt = asNumber(data.attempt);
        if (attempt !== null) acc.attempt = attempt;
        const cli = asString(data.cli);
        const model = asString(data.model);
        const nodeKind = asString(data.nodeKind);
        if (cli) acc.cli = cli;
        if (model) acc.model = model;
        if (nodeKind) acc.kind = nodeKind;
        if (ts !== null && acc.startedAt === null) acc.startedAt = ts;
        break;
      }
      case "node.session.captured": {
        const cli = asString(data.cli);
        const model = asString(data.model);
        if (cli) acc.cli = cli;
        if (model) acc.model = model;
        break;
      }
      case "node.usage": {
        const tIn = asNumber(data.tokensIn) ?? 0;
        const tOut = asNumber(data.tokensOut) ?? 0;
        const cost = asNumber(data.costUsd) ?? 0;
        acc.tokensIn += tIn;
        acc.tokensOut += tOut;
        acc.costUsd += cost;
        break;
      }
      case "approval.requested": {
        if (ts !== null) {
          acc.approvalOpenAt = ts;
          if (acc.startedAt === null) acc.startedAt = ts;
          if (acc.openSegment?.kind !== "waiting_approval") {
            transitionSegment(acc, "waiting_approval", ts);
          }
        }
        break;
      }
      case "approval.resolved": {
        if (ts !== null) {
          acc.approvalOpenAt = null;
          if (acc.openSegment?.kind === "waiting_approval") {
            closeOpenSegment(acc, ts);
          }
        }
        break;
      }
      case "loop.started": {
        acc.kind = "loop";
        if (ts !== null && acc.startedAt === null) acc.startedAt = ts;
        break;
      }
      case "foreach.started": {
        acc.kind = "foreach";
        if (ts !== null && acc.startedAt === null) acc.startedAt = ts;
        break;
      }
      case "map.started": {
        acc.kind = "map";
        if (ts !== null && acc.startedAt === null) acc.startedAt = ts;
        break;
      }
      default:
        break;
    }
  }

  // Merge facts from view.executions (handles views without full events, or fills missing fields)
  for (const [execPath, exec] of Object.entries(view.executions)) {
    const existing = accumulators.get(execPath);
    if (!existing) {
      if (exec.status === "pending" || exec.status === "skipped") continue;
      if (exec.startedAt === null && exec.endedAt === null) continue;
      if (
        isReplay &&
        playheadMs !== null &&
        exec.startedAt !== null &&
        exec.startedAt > playheadMs
      ) {
        continue;
      }
      const meta = nodeMeta.get(exec.nodeId);
      const start = exec.startedAt ?? exec.endedAt ?? firstScopedTs ?? 0;
      const end =
        isReplay && playheadMs !== null && exec.endedAt !== null && exec.endedAt > playheadMs
          ? null
          : (exec.endedAt ?? null);
      const segKind = segmentKindForStatus(exec.status) ?? "active";
      accumulators.set(execPath, {
        path: execPath,
        nodeId: exec.nodeId,
        kind: exec.kind ?? meta?.type ?? "agent",
        status: exec.status,
        attempt: exec.attempt,
        cli: exec.cli ?? meta?.cli ?? null,
        model: exec.model ?? meta?.model ?? null,
        firstTs: start,
        lastTs: end ?? start,
        startedAt: start,
        endedAt: end,
        tokensIn: exec.tokensIn,
        tokensOut: exec.tokensOut,
        costUsd: exec.costUsd,
        segments: end !== null ? [{ kind: segKind, startMs: start, endMs: end }] : [],
        openSegment: end === null ? { kind: segKind, startMs: start, endMs: null } : null,
        approvalOpenAt: null,
      });
    } else {
      mergeViewExec(existing, exec, isReplay);
    }
  }

  // Determine run start, elapsed end, and scale end timestamps
  let minSpanStart: number | null = null;
  let maxSpanEnd: number | null = null;
  for (const acc of accumulators.values()) {
    if (acc.status === "skipped" || acc.status === "pending") continue;
    const s = acc.startedAt ?? acc.firstTs;
    const e = acc.endedAt ?? acc.lastTs;
    if (s !== null && (minSpanStart === null || s < minSpanStart)) minSpanStart = s;
    if (e !== null && (maxSpanEnd === null || e > maxSpanEnd)) maxSpanEnd = e;
  }

  const runStartMs =
    runStartFromEvents ?? view.activeSince ?? firstScopedTs ?? minSpanStart ?? fullMinTs ?? 0;

  const isRunLive =
    !isReplay &&
    (view.status === "running" || view.status === "waiting_approval" || view.status === "paused");

  let runEndMs: number;
  if (isReplay) {
    runEndMs = Math.max(runStartMs, playheadMs ?? lastScopedTs ?? maxSpanEnd ?? runStartMs);
  } else {
    const candidateEnd =
      runEndFromEvents ??
      (isRunLive && nowMs !== undefined ? nowMs : null) ??
      lastScopedTs ??
      maxSpanEnd ??
      runStartMs;
    runEndMs = Math.max(runStartMs, candidateEnd, maxSpanEnd ?? runStartMs);
  }

  const scaleEndMs = isReplay ? Math.max(runEndMs, fullMaxTs ?? runEndMs) : runEndMs;

  const totalWallMs = Math.max(0, runEndMs - runStartMs);
  const scaleDurationMs = Math.max(0, scaleEndMs - runStartMs);
  const axisDenom = Math.max(1, scaleDurationMs);

  // Identify which paths have children (containers like loop / foreach / map)
  const parentCounts = new Map<string, number>();
  for (const acc of accumulators.values()) {
    if (acc.status === "skipped" || acc.status === "pending") continue;
    const info = parsePathInfo(acc.path);
    if (info.parentPath && accumulators.has(info.parentPath)) {
      parentCounts.set(info.parentPath, (parentCounts.get(info.parentPath) ?? 0) + 1);
    }
  }

  // Finalize spans
  const rawSpans: TimelineSpan[] = [];
  for (const acc of accumulators.values()) {
    if (acc.status === "skipped" || acc.status === "pending") continue;
    const info = parsePathInfo(acc.path);
    const meta = nodeMeta.get(info.nodeId);

    const rawStart =
      acc.segments[0]?.startMs ??
      acc.openSegment?.startMs ??
      acc.startedAt ??
      acc.firstTs ??
      runStartMs;
    const spanStartMs = Math.max(runStartMs, rawStart);

    const open = acc.openSegment !== null || !isTerminalStatus(acc.status);
    let spanEndMs: number;
    let clippedAtPlayhead = false;
    if (isReplay && playheadMs !== null) {
      if (open || (acc.endedAt !== null && acc.endedAt > playheadMs)) {
        spanEndMs = Math.max(spanStartMs, playheadMs);
        clippedAtPlayhead = true;
      } else {
        spanEndMs = Math.max(spanStartMs, acc.endedAt ?? acc.lastTs ?? playheadMs);
      }
    } else if (open) {
      spanEndMs = Math.max(spanStartMs, runEndMs);
    } else {
      spanEndMs = Math.max(spanStartMs, acc.endedAt ?? acc.lastTs ?? spanStartMs);
    }

    // Build finalized segments clipped to [spanStartMs, spanEndMs]
    const finalizedSegments: TimelineSegment[] = [];
    const allRaw: RawSegment[] = [
      ...acc.segments,
      ...(acc.openSegment ? [{ ...acc.openSegment, endMs: spanEndMs }] : []),
    ];

    if (allRaw.length === 0) {
      const kind = segmentKindForStatus(acc.status) ?? "active";
      const dur = Math.max(0, spanEndMs - spanStartMs);
      finalizedSegments.push({
        kind,
        startMs: spanStartMs,
        endMs: spanEndMs,
        durationMs: dur,
        offsetPct: clampPct(((spanStartMs - runStartMs) / axisDenom) * 100),
        widthPct: scaleDurationMs > 0 ? clampPct((dur / axisDenom) * 100) : 0,
      });
    } else {
      for (const seg of allRaw) {
        const s = Math.max(spanStartMs, seg.startMs);
        const e = Math.min(spanEndMs, Math.max(s, seg.endMs ?? spanEndMs));
        const dur = Math.max(0, e - s);
        if (dur === 0 && allRaw.length > 1) continue;
        finalizedSegments.push({
          kind: seg.kind,
          startMs: s,
          endMs: e,
          durationMs: dur,
          offsetPct: clampPct(((s - runStartMs) / axisDenom) * 100),
          widthPct: scaleDurationMs > 0 ? clampPct((dur / axisDenom) * 100) : 0,
        });
      }
    }

    let activeMs = 0;
    let approvalWaitMs = 0;
    let quotaWaitMs = 0;
    let queuedWaitMs = 0;
    for (const seg of finalizedSegments) {
      if (seg.kind === "active") activeMs += seg.durationMs;
      else if (seg.kind === "waiting_approval") approvalWaitMs += seg.durationMs;
      else if (seg.kind === "waiting_quota") quotaWaitMs += seg.durationMs;
      else if (seg.kind === "queued") queuedWaitMs += seg.durationMs;
    }

    const durationMs = Math.max(0, spanEndMs - spanStartMs);
    const waitMs = approvalWaitMs + quotaWaitMs + queuedWaitMs;
    const isContainer = (parentCounts.get(acc.path) ?? 0) > 0;
    const effectiveParent =
      info.parentPath && accumulators.has(info.parentPath) ? info.parentPath : null;

    rawSpans.push({
      path: acc.path,
      nodeId: info.nodeId,
      name: meta?.name ?? info.nodeId,
      kind: acc.kind ?? meta?.type ?? "agent",
      status: acc.status,
      depth: effectiveParent === null ? 0 : info.depth,
      parentPath: effectiveParent,
      scopeBadge: info.scopeBadge,
      round: info.round,
      index: info.index,
      startMs: spanStartMs,
      endMs: spanEndMs,
      offsetMs: Math.max(0, spanStartMs - runStartMs),
      durationMs,
      activeMs,
      waitMs,
      approvalWaitMs,
      quotaWaitMs,
      queuedWaitMs,
      offsetPct: clampPct(((spanStartMs - runStartMs) / axisDenom) * 100),
      widthPct: scaleDurationMs > 0 ? clampPct((durationMs / axisDenom) * 100) : 0,
      segments: finalizedSegments,
      tokensIn: acc.tokensIn,
      tokensOut: acc.tokensOut,
      costUsd: acc.costUsd,
      cli: acc.cli,
      model: acc.model,
      attempt: acc.attempt,
      isCriticalPath: false,
      isSlowest: false,
      isContainer,
      inProgress: open,
      clippedAtPlayhead,
    });
  }

  // Order spans: top-level chronologically, with children grouped under their parent
  const topSpans = rawSpans
    .filter((s) => s.parentPath === null)
    .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs || a.path.localeCompare(b.path));

  const childrenByParent = new Map<string, TimelineSpan[]>();
  for (const span of rawSpans) {
    if (span.parentPath === null) continue;
    const list = childrenByParent.get(span.parentPath) ?? [];
    list.push(span);
    childrenByParent.set(span.parentPath, list);
  }
  for (const list of childrenByParent.values()) {
    list.sort(
      (a, b) =>
        (a.round ?? 0) - (b.round ?? 0) ||
        (a.index ?? 0) - (b.index ?? 0) ||
        a.startMs - b.startMs ||
        a.path.localeCompare(b.path),
    );
  }

  const orderedSpans: TimelineSpan[] = [];
  const placed = new Set<string>();
  const appendTree = (span: TimelineSpan): void => {
    if (placed.has(span.path)) return;
    placed.add(span.path);
    orderedSpans.push(span);
    const kids = childrenByParent.get(span.path);
    if (kids) {
      for (const kid of kids) appendTree(kid);
    }
  };
  for (const span of topSpans) appendTree(span);
  for (const span of rawSpans) appendTree(span);

  // Critical path
  const cp = computeCriticalPath(orderedSpans, graphEdges);

  // Slowest span (prefer non-container spans; fall back to any span)
  const leafSpans = orderedSpans.filter((s) => !s.isContainer);
  const slowestCandidates = leafSpans.length > 0 ? leafSpans : orderedSpans;
  let slowestPath: string | null = null;
  let maxDuration = -1;
  for (const span of slowestCandidates) {
    if (span.durationMs > maxDuration) {
      maxDuration = span.durationMs;
      slowestPath = span.path;
    }
  }
  if (maxDuration <= 0 && slowestCandidates.length === 0) slowestPath = null;

  const finalSpans = orderedSpans.map((span) => ({
    ...span,
    isCriticalPath: cp.ids.has(span.path),
    isSlowest: slowestPath !== null && span.path === slowestPath && span.durationMs > 0,
  }));

  // Aggregate totals across leaf spans (avoiding double counting container + children)
  let totalActiveMs = 0;
  let totalWaitMs = 0;
  let leafCostUsd = 0;
  let leafTokens = 0;
  for (const span of finalSpans) {
    if (span.isContainer) continue;
    totalActiveMs += span.activeMs;
    totalWaitMs += span.waitMs;
    leafCostUsd += span.costUsd;
    leafTokens += span.tokensIn + span.tokensOut;
  }

  const totalCostUsd = leafCostUsd > 0 ? leafCostUsd : view.budget.usd;
  const totalTokens = leafTokens > 0 ? leafTokens : view.budget.tokens;
  const parallelismFactor =
    totalWallMs > 0 ? totalActiveMs / totalWallMs : totalActiveMs > 0 ? 1 : 0;

  const slowestSpan = finalSpans.find((s) => s.isSlowest) ?? null;
  const playheadPct =
    isReplay && playheadMs !== null
      ? clampPct(((playheadMs - runStartMs) / axisDenom) * 100)
      : null;

  return {
    spans: finalSpans,
    runStartMs,
    runEndMs,
    totalWallMs,
    scaleDurationMs,
    totalActiveMs,
    totalWaitMs,
    parallelismFactor,
    totalCostUsd,
    totalTokens,
    slowestSpan,
    criticalPathIds: [...cp.ids],
    criticalPathMs: cp.totalMs,
    isReplay,
    playheadMs: isReplay ? playheadMs : null,
    playheadPct,
  };
}

function mergeViewExec(acc: SpanAccumulator, exec: ExecView, isReplay: boolean): void {
  if (acc.kind === null && exec.kind !== null) acc.kind = exec.kind;
  if (acc.cli === null && exec.cli !== null) acc.cli = exec.cli;
  if (acc.model === null && exec.model !== null) acc.model = exec.model;
  if (acc.startedAt === null && exec.startedAt !== null) acc.startedAt = exec.startedAt;
  if (!isReplay && acc.endedAt === null && exec.endedAt !== null) acc.endedAt = exec.endedAt;
  if (
    !isReplay &&
    acc.tokensIn === 0 &&
    acc.tokensOut === 0 &&
    (exec.tokensIn > 0 || exec.tokensOut > 0)
  ) {
    acc.tokensIn = exec.tokensIn;
    acc.tokensOut = exec.tokensOut;
  }
  if (!isReplay && acc.costUsd === 0 && exec.costUsd > 0) acc.costUsd = exec.costUsd;
}
