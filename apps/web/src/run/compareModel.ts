import type { RunDetailResponse } from "@devchestra/api";
import type {
  EventEnvelope,
  ExecStatus,
  ExecView,
  JsonObject,
  JsonValue,
  RunStatus,
} from "@devchestra/core";
import type { WorkflowSnapshot } from "./RunCanvas.js";

export type DeltaDirection = "improved" | "regressed" | "neutral";

export interface DeltaMetric {
  a: number | null;
  b: number | null;
  /** b - a */
  delta: number | null;
  /** ((b - a) / a) * 100 when a > 0 */
  pctChange: number | null;
  direction: DeltaDirection;
}

export type StatusComparisonKind =
  | "same"
  | "improved"
  | "regressed"
  | "added"
  | "removed"
  | "changed";

export type JsonDiffKind = "added" | "removed" | "changed";

export interface JsonDiffEntry {
  path: string;
  kind: JsonDiffKind;
  before?: JsonValue | undefined;
  after?: JsonValue | undefined;
}

export interface JsonDiffResult {
  entries: JsonDiffEntry[];
  addedCount: number;
  removedCount: number;
  changedCount: number;
  truncated: boolean;
}

export interface ProviderModelRef {
  cli: string | null;
  model: string | null;
}

export interface NodeComparisonRow {
  path: string;
  nodeId: string;
  name: string;
  kind: string;
  presence: "both" | "only_a" | "only_b";
  statusA: ExecStatus | string | null;
  statusB: ExecStatus | string | null;
  statusChange: StatusComparisonKind;
  providerA: ProviderModelRef;
  providerB: ProviderModelRef;
  providerChanged: boolean;
  duration: DeltaMetric;
  costUsd: DeltaMetric;
  tokens: DeltaMetric;
  outputIdA: string | null;
  outputIdB: string | null;
  outputHashA: string | null;
  outputHashB: string | null;
  outputChanged: boolean;
  outputA: JsonValue | null | undefined;
  outputB: JsonValue | null | undefined;
  outputDiff: JsonDiffResult | null;
}

export interface RunComparisonSide {
  runId: string;
  runNumber: number;
  workflowId: string;
  workflowName: string;
  status: RunStatus | string;
  wallMs: number | null;
  activeMs: number;
  costUsd: number;
  tokens: number;
  params: JsonObject;
  result: JsonValue | null;
  startedAt: number | null;
  endedAt: number | null;
}

export interface RunComparison {
  a: RunComparisonSide;
  b: RunComparisonSide;
  sameWorkflow: boolean;
  statusChange: StatusComparisonKind;
  wallDuration: DeltaMetric;
  activeDuration: DeltaMetric;
  costUsd: DeltaMetric;
  tokens: DeltaMetric;
  paramDiff: JsonDiffResult;
  resultDiff: JsonDiffResult | null;
  nodes: NodeComparisonRow[];
  maxNodeDurationMs: number;
  summary: {
    totalNodes: number;
    regressions: number;
    improvements: number;
    addedNodes: number;
    removedNodes: number;
    providerChanges: number;
    outputChanges: number;
  };
}

export interface ComparableRunInput {
  detail: RunDetailResponse;
  events?: readonly EventEnvelope[];
  /** Optional map of execution path -> output JSON payload. */
  outputs?: Readonly<Record<string, JsonValue | null | undefined>>;
}

const MAX_DIFF_ENTRIES = 500;

function isPlainObject(value: unknown): value is Record<string, JsonValue> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function jsonEqual(a: JsonValue | undefined, b: JsonValue | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined || a === null || b === null) return false;
  if (typeof a !== typeof b) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return false;
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!jsonEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    for (const key of keysA) {
      if (!Object.hasOwn(b, key)) return false;
      if (!jsonEqual(a[key], b[key])) return false;
    }
    return true;
  }
  return false;
}

function formatChildPath(parent: string, key: string): string {
  if (parent === "") return key;
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(key)
    ? `${parent}.${key}`
    : `${parent}[${JSON.stringify(key)}]`;
}

function formatIndexPath(parent: string, index: number): string {
  return parent === "" ? `[${index}]` : `${parent}[${index}]`;
}

/**
 * Pure structured JSON diff engine. Produces a deterministic list of added,
 * removed, and changed JSON paths/values between two JSON values.
 */
export function diffJsonValues(
  before: JsonValue | null | undefined,
  after: JsonValue | null | undefined,
  maxEntries: number = MAX_DIFF_ENTRIES,
): JsonDiffResult {
  const entries: JsonDiffEntry[] = [];
  let truncated = false;

  const push = (entry: JsonDiffEntry): boolean => {
    if (entries.length >= maxEntries) {
      truncated = true;
      return false;
    }
    entries.push(entry);
    return true;
  };

  const walk = (a: JsonValue | undefined, b: JsonValue | undefined, path: string): void => {
    if (truncated) return;
    if (jsonEqual(a, b)) return;

    if (a === undefined && b !== undefined) {
      push({ path: path || "(root)", kind: "added", after: b });
      return;
    }
    if (a !== undefined && b === undefined) {
      push({ path: path || "(root)", kind: "removed", before: a });
      return;
    }

    if (isPlainObject(a) && isPlainObject(b)) {
      const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
      for (const key of keys) {
        if (truncated) return;
        const hasA = Object.hasOwn(a, key);
        const hasB = Object.hasOwn(b, key);
        const childPath = formatChildPath(path, key);
        if (!hasA && hasB) {
          push({ path: childPath, kind: "added", after: b[key] });
        } else if (hasA && !hasB) {
          push({ path: childPath, kind: "removed", before: a[key] });
        } else {
          walk(a[key], b[key], childPath);
        }
      }
      return;
    }

    if (Array.isArray(a) && Array.isArray(b)) {
      const len = Math.max(a.length, b.length);
      for (let i = 0; i < len; i += 1) {
        if (truncated) return;
        const childPath = formatIndexPath(path, i);
        if (i >= a.length) {
          push({ path: childPath, kind: "added", after: b[i] });
        } else if (i >= b.length) {
          push({ path: childPath, kind: "removed", before: a[i] });
        } else {
          walk(a[i], b[i], childPath);
        }
      }
      return;
    }

    push({ path: path || "(root)", kind: "changed", before: a, after: b });
  };

  if (before === undefined && after === undefined) {
    return { entries: [], addedCount: 0, removedCount: 0, changedCount: 0, truncated: false };
  }
  walk(before === undefined ? undefined : before, after === undefined ? undefined : after, "");

  let addedCount = 0;
  let removedCount = 0;
  let changedCount = 0;
  for (const entry of entries) {
    if (entry.kind === "added") addedCount += 1;
    else if (entry.kind === "removed") removedCount += 1;
    else changedCount += 1;
  }

  return { entries, addedCount, removedCount, changedCount, truncated };
}

/**
 * Compute numeric delta `b - a` where lower values represent an improvement
 * (duration, cost, token count).
 */
export function computeLowerIsBetterDelta(
  a: number | null,
  b: number | null,
  epsilon = 0,
): DeltaMetric {
  if (a === null || b === null || !Number.isFinite(a) || !Number.isFinite(b)) {
    return { a, b, delta: null, pctChange: null, direction: "neutral" };
  }
  const delta = b - a;
  const pctChange = a > 0 ? (delta / a) * 100 : null;
  let direction: DeltaDirection = "neutral";
  if (Math.abs(delta) > epsilon) {
    direction = delta < 0 ? "improved" : "regressed";
  }
  return { a, b, delta, pctChange, direction };
}

function isBadStatus(status: string | null): boolean {
  return (
    status === "failed" ||
    status === "rejected" ||
    status === "cancelled" ||
    status === "interrupted" ||
    status === "error"
  );
}

export function classifyStatusChange(
  statusA: string | null,
  statusB: string | null,
): StatusComparisonKind {
  if (statusA === null && statusB !== null) return "added";
  if (statusA !== null && statusB === null) return "removed";
  if (statusA === statusB) return "same";
  if (statusB === "succeeded" && isBadStatus(statusA)) return "improved";
  if (statusA === "succeeded" && isBadStatus(statusB)) return "regressed";
  if (statusB === "succeeded" && statusA !== "succeeded" && statusA !== "skipped") {
    return "improved";
  }
  if (isBadStatus(statusB) && !isBadStatus(statusA)) return "regressed";
  if (isBadStatus(statusA) && !isBadStatus(statusB)) return "improved";
  return "changed";
}

function parseTs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

interface SnapshotNodeInfo {
  id: string;
  name: string;
  type: string;
  cli: string | null;
  model: string | null;
}

function indexSnapshotNodes(snapshot: WorkflowSnapshot | null): {
  byId: Map<string, SnapshotNodeInfo>;
  order: string[];
} {
  const byId = new Map<string, SnapshotNodeInfo>();
  const order: string[] = [];
  if (!snapshot) return { byId, order };

  const visit = (nodes: WorkflowSnapshot["graph"]["nodes"]): void => {
    for (const node of nodes) {
      byId.set(node.id, {
        id: node.id,
        name: node.name || node.id,
        type: node.type,
        cli: typeof node.cli === "string" ? node.cli : null,
        model: typeof node.model === "string" ? node.model : null,
      });
      order.push(node.id);
      if (node.body) visit(node.body.nodes);
    }
  };

  visit(snapshot.graph.nodes);
  return { byId, order };
}

function extractRunFacts(input: ComparableRunInput): {
  side: RunComparisonSide;
  execDurations: Map<string, number>;
} {
  const { detail, events = [] } = input;
  const { run, view, snapshot } = detail;

  let params: JsonObject = {};
  let result: JsonValue | null = null;
  let firstEventMs: number | null = null;
  let lastEventMs: number | null = null;
  const execStartByEvent = new Map<string, number>();
  const execEndByEvent = new Map<string, number>();

  for (const event of events) {
    const ts = parseTs(event.ts);
    if (ts !== null) {
      if (firstEventMs === null || ts < firstEventMs) firstEventMs = ts;
      if (lastEventMs === null || ts > lastEventMs) lastEventMs = ts;
    }
    const payload = (event.payload ?? {}) as Record<string, unknown>;
    if (event.type === "run.created" && isPlainObject(payload.params)) {
      params = payload.params;
    }
    if (event.type === "run.completed" && payload.result !== undefined) {
      result = (payload.result ?? null) as JsonValue | null;
    }
    if (event.path !== "" && ts !== null) {
      if (event.type === "node.state") {
        const to = payload.to;
        if (
          (to === "running" || to === "validating" || to === "waiting_approval") &&
          !execStartByEvent.has(event.path)
        ) {
          execStartByEvent.set(event.path, ts);
        }
        if (
          to === "succeeded" ||
          to === "failed" ||
          to === "rejected" ||
          to === "cancelled" ||
          to === "interrupted"
        ) {
          execEndByEvent.set(event.path, ts);
        }
      }
    }
  }

  const startedAt = run.startedAt ?? view.activeSince ?? firstEventMs;
  const endedAt = run.endedAt ?? lastEventMs;
  const wallMs =
    startedAt !== null && endedAt !== null && endedAt >= startedAt
      ? endedAt - startedAt
      : view.budget.activeMs > 0
        ? view.budget.activeMs
        : run.activeMs > 0
          ? run.activeMs
          : null;

  const execDurations = new Map<string, number>();
  for (const [path, exec] of Object.entries(view.executions)) {
    const s = exec.startedAt ?? execStartByEvent.get(path) ?? null;
    const e = exec.endedAt ?? execEndByEvent.get(path) ?? null;
    if (s !== null && e !== null && e >= s) {
      execDurations.set(path, e - s);
    }
  }

  const activeMs = view.budget.activeMs || run.activeMs;
  const costUsd = view.budget.usd || run.costUsd;
  const tokens = view.budget.tokens || run.tokens;

  const side: RunComparisonSide = {
    runId: run.id,
    runNumber: run.runNumber,
    workflowId: run.workflowId,
    workflowName: run.workflowName ?? snapshot.name ?? run.workflowId,
    status: view.status || run.status,
    wallMs,
    activeMs,
    costUsd,
    tokens,
    params,
    result,
    startedAt,
    endedAt,
  };

  return { side, execDurations };
}

function outputRefFor(exec: ExecView | undefined): { id: string | null; hash: string | null } {
  if (!exec) return { id: null, hash: null };
  if (exec.acceptedResult) {
    return { id: exec.acceptedResult.outputId, hash: exec.acceptedResult.outputHash };
  }
  if (exec.recordedOutput) {
    return { id: exec.recordedOutput.outputId, hash: exec.recordedOutput.outputHash };
  }
  return { id: null, hash: null };
}

function nodeIdFromPath(path: string, exec: ExecView | undefined): string {
  if (exec?.nodeId) return exec.nodeId;
  const slash = path.lastIndexOf("/");
  const tail = slash === -1 ? path : path.slice(slash + 1);
  return tail.replace(/(?:\[[0-9]+\]|#[0-9]+)$/u, "");
}

function resolveProvider(
  exec: ExecView | undefined,
  snap: SnapshotNodeInfo | undefined,
): ProviderModelRef {
  return {
    cli: exec?.cli ?? snap?.cli ?? null,
    model: exec?.model ?? snap?.model ?? null,
  };
}

/**
 * Pure side-by-side comparison of two loaded DevChestra runs.
 * Baseline = `inputA`, Comparison/Candidate = `inputB`. Deltas are `B - A`.
 */
export function compareRuns(inputA: ComparableRunInput, inputB: ComparableRunInput): RunComparison {
  const factsA = extractRunFacts(inputA);
  const factsB = extractRunFacts(inputB);

  const snapA = indexSnapshotNodes(inputA.detail.snapshot);
  const snapB = indexSnapshotNodes(inputB.detail.snapshot);

  const execsA = inputA.detail.view.executions;
  const execsB = inputB.detail.view.executions;

  // Build deterministic union of node paths:
  // 1) Executed paths from A ordered by start time (then snapshot order)
  // 2) Executed paths from B not in A, ordered by start time (then snapshot order)
  // 3) Snapshot-only nodes that exist in one workflow graph vs the other if neither ran (skip purely pending/unexecuted start/end duplicates)
  const sortExecPaths = (execs: Record<string, ExecView>, order: string[]): string[] => {
    const orderIdx = new Map(order.map((id, idx) => [id, idx]));
    return Object.keys(execs).sort((p1, p2) => {
      const e1 = execs[p1];
      const e2 = execs[p2];
      const s1 = e1?.startedAt ?? Number.MAX_SAFE_INTEGER;
      const s2 = e2?.startedAt ?? Number.MAX_SAFE_INTEGER;
      if (s1 !== s2) return s1 - s2;
      const i1 = orderIdx.get(e1?.nodeId ?? p1) ?? Number.MAX_SAFE_INTEGER;
      const i2 = orderIdx.get(e2?.nodeId ?? p2) ?? Number.MAX_SAFE_INTEGER;
      if (i1 !== i2) return i1 - i2;
      return p1.localeCompare(p2);
    });
  };

  const orderedPaths: string[] = [];
  const seen = new Set<string>();
  const addPath = (p: string): void => {
    if (seen.has(p)) return;
    seen.add(p);
    orderedPaths.push(p);
  };

  for (const p of sortExecPaths(execsA, snapA.order)) addPath(p);
  for (const p of sortExecPaths(execsB, snapB.order)) addPath(p);

  // Also include snapshot nodes that were added/removed between graphs even if skipped/not in executions
  for (const id of snapA.order) {
    if (!seen.has(id) && !snapB.byId.has(id)) addPath(id);
  }
  for (const id of snapB.order) {
    if (!seen.has(id) && !snapA.byId.has(id)) addPath(id);
  }

  let maxNodeDurationMs = 0;
  let regressions = 0;
  let improvements = 0;
  let addedNodes = 0;
  let removedNodes = 0;
  let providerChanges = 0;
  let outputChanges = 0;

  const nodes: NodeComparisonRow[] = orderedPaths.map((path) => {
    const execA = execsA[path];
    const execB = execsB[path];
    const nodeId = nodeIdFromPath(path, execA ?? execB);
    const infoA = snapA.byId.get(nodeId);
    const infoB = snapB.byId.get(nodeId);

    const inA = execA !== undefined || infoA !== undefined;
    const inB = execB !== undefined || infoB !== undefined;
    const presence: NodeComparisonRow["presence"] = inA && inB ? "both" : inA ? "only_a" : "only_b";

    const statusA = execA ? execA.status : null;
    const statusB = execB ? execB.status : null;
    const statusChange =
      presence === "only_a"
        ? "removed"
        : presence === "only_b"
          ? "added"
          : classifyStatusChange(statusA, statusB);

    const providerA = resolveProvider(execA, infoA);
    const providerB = resolveProvider(execB, infoB);
    const providerChanged =
      presence === "both" &&
      (providerA.cli !== providerB.cli || providerA.model !== providerB.model);

    const durA = factsA.execDurations.get(path) ?? null;
    const durB = factsB.execDurations.get(path) ?? null;
    if (durA !== null && durA > maxNodeDurationMs) maxNodeDurationMs = durA;
    if (durB !== null && durB > maxNodeDurationMs) maxNodeDurationMs = durB;

    const costA = execA ? execA.costUsd : null;
    const costB = execB ? execB.costUsd : null;
    const tokensA = execA ? execA.tokensIn + execA.tokensOut : null;
    const tokensB = execB ? execB.tokensIn + execB.tokensOut : null;

    const outRefA = outputRefFor(execA);
    const outRefB = outputRefFor(execB);

    const outputA = inputA.outputs?.[path];
    const outputB = inputB.outputs?.[path];
    const hasLoadedOutputs = outputA !== undefined || outputB !== undefined;
    const outputDiff = hasLoadedOutputs ? diffJsonValues(outputA, outputB) : null;

    const outputChanged =
      outputDiff !== null
        ? outputDiff.entries.length > 0
        : outRefA.hash !== outRefB.hash && (outRefA.hash !== null || outRefB.hash !== null);

    if (statusChange === "regressed") regressions += 1;
    if (statusChange === "improved") improvements += 1;
    if (presence === "only_b") addedNodes += 1;
    if (presence === "only_a") removedNodes += 1;
    if (providerChanged) providerChanges += 1;
    if (outputChanged) outputChanges += 1;

    return {
      path,
      nodeId,
      name: infoB?.name ?? infoA?.name ?? nodeId,
      kind: execB?.kind ?? execA?.kind ?? infoB?.type ?? infoA?.type ?? "agent",
      presence,
      statusA,
      statusB,
      statusChange,
      providerA,
      providerB,
      providerChanged,
      duration: computeLowerIsBetterDelta(durA, durB, 1),
      costUsd: computeLowerIsBetterDelta(costA, costB, 0.00005),
      tokens: computeLowerIsBetterDelta(tokensA, tokensB, 0),
      outputIdA: outRefA.id,
      outputIdB: outRefB.id,
      outputHashA: outRefA.hash,
      outputHashB: outRefB.hash,
      outputChanged,
      outputA,
      outputB,
      outputDiff,
    };
  });

  const paramDiff = diffJsonValues(factsA.side.params, factsB.side.params);
  const resultDiff =
    factsA.side.result !== null || factsB.side.result !== null
      ? diffJsonValues(factsA.side.result, factsB.side.result)
      : null;

  return {
    a: factsA.side,
    b: factsB.side,
    sameWorkflow: factsA.side.workflowId === factsB.side.workflowId,
    statusChange: classifyStatusChange(factsA.side.status, factsB.side.status),
    wallDuration: computeLowerIsBetterDelta(factsA.side.wallMs, factsB.side.wallMs, 1),
    activeDuration: computeLowerIsBetterDelta(factsA.side.activeMs, factsB.side.activeMs, 1),
    costUsd: computeLowerIsBetterDelta(factsA.side.costUsd, factsB.side.costUsd, 0.00005),
    tokens: computeLowerIsBetterDelta(factsA.side.tokens, factsB.side.tokens, 0),
    paramDiff,
    resultDiff,
    nodes,
    maxNodeDurationMs,
    summary: {
      totalNodes: nodes.length,
      regressions,
      improvements,
      addedNodes,
      removedNodes,
      providerChanges,
      outputChanges,
    },
  };
}
