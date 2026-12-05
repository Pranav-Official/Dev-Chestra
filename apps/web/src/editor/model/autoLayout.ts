import type { WorkflowFile, WorkflowNode } from "@devchestra/schema";
import { nodeIdOfEndpoint, snap, snapPosition } from "./graph.js";
import { parseEndpoint } from "./routing.js";
import type { LayoutDirection, Position } from "./types.js";

export type { LayoutDirection };

export interface AutoLayoutOptions {
  direction?: LayoutDirection;
  originX?: number;
  originY?: number;
  /** Horizontal gap between layers in LR mode (or nodes in TB mode). */
  columnGap?: number;
  /** Vertical gap between sibling nodes in LR mode (or layers in TB mode). */
  rowGap?: number;
  /** Gap separating disconnected graph components. */
  componentGap?: number;
}

const NODE_WIDTH = 168;
const BASE_NODE_HEIGHT = 76;
const HANDLE_ROW_HEIGHT = 20;
const PROBE_CLEARANCE = 152;

function hasPollingProbe(node: WorkflowNode): boolean {
  if (node.type !== "start") return false;
  return (node as { polling?: { enabled?: boolean } }).polling?.enabled === true;
}

function estimateNodeHeight(node: WorkflowNode): number {
  switch (node.type) {
    case "gate":
      return BASE_NODE_HEIGHT + Math.max(2, node.branches.length) * HANDLE_ROW_HEIGHT;
    case "join":
      return BASE_NODE_HEIGHT + Math.max(1, node.inputs.length) * HANDLE_ROW_HEIGHT;
    case "decision": {
      const count =
        node.mode.kind === "boolean"
          ? 3
          : node.mode.kind === "choice"
            ? node.mode.branches.length + 1
            : node.mode.bands.length + 1;
      return BASE_NODE_HEIGHT + count * HANDLE_ROW_HEIGHT;
    }
    case "approval":
    case "loop":
    case "workflow":
      return BASE_NODE_HEIGHT + 2 * HANDLE_ROW_HEIGHT;
    default:
      return BASE_NODE_HEIGHT;
  }
}

/**
 * Relative handle order on a source node so branching edges keep their natural
 * top-to-bottom / left-to-right visual order during crossing minimization.
 */
function sourceHandleOrder(node: WorkflowNode | undefined, handle: string | null): number {
  if (node === undefined || handle === null) return 0;
  if (node.type === "gate") {
    const idx = node.branches.findIndex((b) => b.id === handle);
    return idx === -1 ? node.branches.length : idx;
  }
  if (node.type === "decision") {
    if (handle === "uncertain") return 100;
    if (node.mode.kind === "boolean") return handle === "true" ? 0 : 1;
    if (node.mode.kind === "choice") {
      const idx = node.mode.branches.findIndex((b) => b.id === handle);
      return idx === -1 ? 50 : idx;
    }
    const idx = node.mode.bands.findIndex((b) => b.id === handle);
    return idx === -1 ? 50 : idx;
  }
  if (node.type === "approval") return handle === "rejected" ? 1 : 0;
  if (node.type === "loop") return handle === "exhausted" ? 1 : 0;
  if (node.type === "workflow") return handle === "failed" ? 1 : 0;
  return 0;
}

interface DirectedEdge {
  from: string;
  to: string;
  handleOrder: number;
}

function buildComponents(
  nodes: readonly WorkflowNode[],
  edges: readonly DirectedEdge[],
  indexById: ReadonlyMap<string, number>,
): string[][] {
  const undirected = new Map<string, Set<string>>();
  for (const node of nodes) undirected.set(node.id, new Set());
  for (const edge of edges) {
    undirected.get(edge.from)?.add(edge.to);
    undirected.get(edge.to)?.add(edge.from);
  }

  const visited = new Set<string>();
  const components: string[][] = [];
  for (const node of nodes) {
    if (visited.has(node.id)) continue;
    const comp: string[] = [];
    const queue = [node.id];
    visited.add(node.id);
    while (queue.length > 0) {
      const id = queue.shift();
      if (id === undefined) continue;
      comp.push(id);
      const neighbors = [...(undirected.get(id) ?? [])].sort(
        (a, b) => (indexById.get(a) ?? 0) - (indexById.get(b) ?? 0),
      );
      for (const next of neighbors) {
        if (!visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
    }
    comp.sort((a, b) => (indexById.get(a) ?? 0) - (indexById.get(b) ?? 0));
    components.push(comp);
  }

  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  components.sort((a, b) => {
    const aHasStart = a.some((id) => nodeById.get(id)?.type === "start") ? 0 : 1;
    const bHasStart = b.some((id) => nodeById.get(id)?.type === "start") ? 0 : 1;
    if (aHasStart !== bHasStart) return aHasStart - bHasStart;
    return (indexById.get(a[0] ?? "") ?? 0) - (indexById.get(b[0] ?? "") ?? 0);
  });

  return components;
}

/**
 * Deterministic cycle-safe topological ordering using Kahn's algorithm with
 * minimum-indegree cycle breaking.
 */
function topologicalOrder(
  comp: readonly string[],
  outEdges: ReadonlyMap<string, DirectedEdge[]>,
  nodeById: ReadonlyMap<string, WorkflowNode>,
  indexById: ReadonlyMap<string, number>,
): string[] {
  const inDegree = new Map<string, number>();
  for (const id of comp) inDegree.set(id, 0);
  for (const id of comp) {
    for (const edge of outEdges.get(id) ?? []) {
      inDegree.set(edge.to, (inDegree.get(edge.to) ?? 0) + 1);
    }
  }

  const priority = (a: string, b: string): number => {
    const aStart = nodeById.get(a)?.type === "start" ? 0 : 1;
    const bStart = nodeById.get(b)?.type === "start" ? 0 : 1;
    if (aStart !== bStart) return aStart - bStart;
    return (indexById.get(a) ?? 0) - (indexById.get(b) ?? 0);
  };

  const remaining = new Set(comp);
  const order: string[] = [];

  while (remaining.size > 0) {
    const ready = [...remaining].filter((id) => (inDegree.get(id) ?? 0) === 0).sort(priority);
    let chosen: string | undefined;
    if (ready.length > 0) {
      chosen = ready[0];
    } else {
      // Break cycles deterministically by picking the node with lowest remaining in-degree.
      chosen = [...remaining].sort((a, b) => {
        const degDiff = (inDegree.get(a) ?? 0) - (inDegree.get(b) ?? 0);
        return degDiff !== 0 ? degDiff : priority(a, b);
      })[0];
    }
    if (chosen === undefined) break;
    remaining.delete(chosen);
    order.push(chosen);
    for (const edge of outEdges.get(chosen) ?? []) {
      if (remaining.has(edge.to)) {
        inDegree.set(edge.to, Math.max(0, (inDegree.get(edge.to) ?? 0) - 1));
      }
    }
  }

  return order;
}

interface ComponentLayout {
  positions: Record<string, Position>;
  width: number;
  height: number;
}

function layoutComponent(
  comp: readonly string[],
  allEdges: readonly DirectedEdge[],
  nodeById: ReadonlyMap<string, WorkflowNode>,
  indexById: ReadonlyMap<string, number>,
  direction: LayoutDirection,
  columnGap: number,
  rowGap: number,
): ComponentLayout {
  const compSet = new Set(comp);
  const compEdges = allEdges.filter((e) => compSet.has(e.from) && compSet.has(e.to));

  const rawOut = new Map<string, DirectedEdge[]>();
  for (const id of comp) rawOut.set(id, []);
  for (const edge of compEdges) {
    rawOut.get(edge.from)?.push(edge);
  }

  const topo = topologicalOrder(comp, rawOut, nodeById, indexById);
  const topoRank = new Map<string, number>(topo.map((id, i) => [id, i]));

  // Keep only forward edges (DAG projection) for layering.
  const dagOut = new Map<string, DirectedEdge[]>();
  const dagIn = new Map<string, DirectedEdge[]>();
  for (const id of comp) {
    dagOut.set(id, []);
    dagIn.set(id, []);
  }
  for (const edge of compEdges) {
    if ((topoRank.get(edge.from) ?? 0) < (topoRank.get(edge.to) ?? 0)) {
      dagOut.get(edge.from)?.push(edge);
      dagIn.get(edge.to)?.push(edge);
    }
  }

  // Longest-path layer assignment.
  const layerOf = new Map<string, number>();
  let maxLayer = 0;
  for (const id of topo) {
    let best = 0;
    for (const edge of dagIn.get(id) ?? []) {
      best = Math.max(best, (layerOf.get(edge.from) ?? 0) + 1);
    }
    layerOf.set(id, best);
    if (best > maxLayer) maxLayer = best;
  }

  const layers: string[][] = Array.from({ length: maxLayer + 1 }, () => []);
  for (const id of topo) {
    layers[layerOf.get(id) ?? 0]?.push(id);
  }

  // Barycenter crossing minimization (4 sweeps alternating forward & backward).
  const sortLayerByBarycenter = (
    layerIdx: number,
    neighborLayerIdx: number,
    useIncoming: boolean,
  ) => {
    const layer = layers[layerIdx];
    const neighborLayer = layers[neighborLayerIdx];
    if (layer === undefined || neighborLayer === undefined || layer.length <= 1) return;
    const neighborPos = new Map<string, number>(neighborLayer.map((id, idx) => [id, idx]));
    const currentPos = new Map<string, number>(layer.map((id, idx) => [id, idx]));

    const weight = new Map<string, number>();
    for (const id of layer) {
      const edges = useIncoming ? (dagIn.get(id) ?? []) : (dagOut.get(id) ?? []);
      let sum = 0;
      let count = 0;
      for (const edge of edges) {
        const other = useIncoming ? edge.from : edge.to;
        const pos = neighborPos.get(other);
        if (pos !== undefined) {
          // Small handle-order nudge preserves gate/approval/loop branch order cleanly.
          const bias = useIncoming ? edge.handleOrder * 0.12 : 0;
          sum += pos + bias;
          count += 1;
        }
      }
      weight.set(id, count > 0 ? sum / count : (currentPos.get(id) ?? 0));
    }

    layer.sort((a, b) => {
      const diff = (weight.get(a) ?? 0) - (weight.get(b) ?? 0);
      if (Math.abs(diff) > 1e-6) return diff;
      return (indexById.get(a) ?? 0) - (indexById.get(b) ?? 0);
    });
  };

  for (let sweep = 0; sweep < 2; sweep += 1) {
    for (let l = 1; l <= maxLayer; l += 1) {
      sortLayerByBarycenter(l, l - 1, true);
    }
    for (let l = maxLayer - 1; l >= 0; l -= 1) {
      sortLayerByBarycenter(l, l + 1, false);
    }
  }

  const positions: Record<string, Position> = {};

  if (direction === "LR") {
    const layerX: number[] = [];
    const colHeights: number[] = [];
    const colStep = snap(NODE_WIDTH + columnGap);

    for (let l = 0; l <= maxLayer; l += 1) {
      layerX.push(l * colStep);
      const ids = layers[l] ?? [];
      let total = 0;
      ids.forEach((id, idx) => {
        const node = nodeById.get(id);
        const topExtra = node !== undefined && hasPollingProbe(node) ? PROBE_CLEARANCE : 0;
        const h = node !== undefined ? estimateNodeHeight(node) : BASE_NODE_HEIGHT;
        total += topExtra + h + (idx > 0 ? rowGap : 0);
      });
      colHeights.push(total);
    }

    const maxColHeight = Math.max(...colHeights, BASE_NODE_HEIGHT);

    for (let l = 0; l <= maxLayer; l += 1) {
      const ids = layers[l] ?? [];
      const colHeight = colHeights[l] ?? BASE_NODE_HEIGHT;
      let y = Math.max(0, snap((maxColHeight - colHeight) / 2));
      for (const id of ids) {
        const node = nodeById.get(id);
        if (node !== undefined && hasPollingProbe(node)) {
          y += PROBE_CLEARANCE;
        }
        positions[id] = snapPosition({ x: layerX[l] ?? 0, y });
        const h = node !== undefined ? estimateNodeHeight(node) : BASE_NODE_HEIGHT;
        y += h + rowGap;
      }
    }

    const width = (maxLayer + 1) * colStep - columnGap;
    return { positions, width: Math.max(NODE_WIDTH, width), height: maxColHeight };
  }

  // Top-to-Bottom (TB) orientation
  const rowStepX = snap(NODE_WIDTH + columnGap);
  const rowWidths: number[] = [];
  const layerHeights: number[] = [];
  const layerProbeTop: number[] = [];

  for (let l = 0; l <= maxLayer; l += 1) {
    const ids = layers[l] ?? [];
    rowWidths.push(ids.length > 0 ? ids.length * rowStepX - columnGap : NODE_WIDTH);
    let maxH = BASE_NODE_HEIGHT;
    let needsProbeTop = false;
    for (const id of ids) {
      const node = nodeById.get(id);
      if (node !== undefined) {
        maxH = Math.max(maxH, estimateNodeHeight(node));
        if (hasPollingProbe(node)) needsProbeTop = true;
      }
    }
    layerHeights.push(maxH);
    layerProbeTop.push(needsProbeTop ? PROBE_CLEARANCE : 0);
  }

  const maxRowWidth = Math.max(...rowWidths, NODE_WIDTH);
  let y = 0;
  for (let l = 0; l <= maxLayer; l += 1) {
    const ids = layers[l] ?? [];
    const rowWidth = rowWidths[l] ?? NODE_WIDTH;
    const startX = Math.max(0, snap((maxRowWidth - rowWidth) / 2));
    y += layerProbeTop[l] ?? 0;
    ids.forEach((id, idx) => {
      positions[id] = snapPosition({ x: startX + idx * rowStepX, y });
    });
    y += (layerHeights[l] ?? BASE_NODE_HEIGHT) + rowGap;
  }

  const totalHeight = Math.max(BASE_NODE_HEIGHT, y - rowGap);
  return { positions, width: maxRowWidth, height: totalHeight };
}

/**
 * Computes a deterministic, snapped layered DAG layout for every node in `file`.
 * Handles branching, diamonds/joins, disconnected components, draft cycles,
 * and polling start nodes (reserving headroom for derived probe nodes).
 */
export function computeAutoLayout(
  file: WorkflowFile,
  options: AutoLayoutOptions = {},
): Record<string, Position> {
  const nodes = file.graph.nodes;
  if (nodes.length === 0) return {};

  const direction = options.direction ?? "LR";
  const originX = options.originX ?? 64;
  const originY = options.originY ?? 64;
  const columnGap = options.columnGap ?? (direction === "LR" ? 88 : 56);
  const rowGap = options.rowGap ?? (direction === "LR" ? 48 : 64);
  const componentGap = options.componentGap ?? 88;

  const nodeById = new Map<string, WorkflowNode>(nodes.map((n) => [n.id, n]));
  const indexById = new Map<string, number>(nodes.map((n, i) => [n.id, i]));

  // Deduplicate parallel edges while preserving the earliest handle order.
  const edgeMap = new Map<string, DirectedEdge>();
  for (const edge of file.graph.edges) {
    const fromParsed = parseEndpoint(edge.from);
    const from = nodeIdOfEndpoint(edge.from);
    const to = nodeIdOfEndpoint(edge.to);
    if (from === to || !nodeById.has(from) || !nodeById.has(to)) continue;
    const key = `${from}->${to}`;
    const handleOrder = sourceHandleOrder(nodeById.get(from), fromParsed.handle);
    const existing = edgeMap.get(key);
    if (existing === undefined || handleOrder < existing.handleOrder) {
      edgeMap.set(key, { from, to, handleOrder });
    }
  }
  const uniqueEdges = [...edgeMap.values()];

  const components = buildComponents(nodes, uniqueEdges, indexById);
  const result: Record<string, Position> = {};

  let offsetX = originX;
  let offsetY = originY;

  for (const comp of components) {
    const laid = layoutComponent(
      comp,
      uniqueEdges,
      nodeById,
      indexById,
      direction,
      columnGap,
      rowGap,
    );
    for (const [id, pos] of Object.entries(laid.positions)) {
      result[id] = snapPosition({ x: offsetX + pos.x, y: offsetY + pos.y });
    }
    if (direction === "LR") {
      offsetY = snap(offsetY + laid.height + componentGap);
    } else {
      offsetX = snap(offsetX + laid.width + componentGap);
    }
  }

  return result;
}
