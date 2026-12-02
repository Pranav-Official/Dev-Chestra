import {
  type EventEnvelope,
  emptyRunView,
  type Path,
  type RunId,
  type RunView,
} from "@devchestra/core";
import { describe, expect, it } from "vitest";
import type { WorkflowSnapshot } from "../src/run/RunCanvas.js";
import { deriveTimeline } from "../src/run/timelineModel.js";

const BASE = Date.parse("2026-11-01T10:00:00.000Z");

function iso(offsetMs: number): string {
  return new Date(BASE + offsetMs).toISOString();
}

function ev(
  id: number,
  offsetMs: number,
  path: string,
  type: string,
  payload: Record<string, unknown> = {},
): EventEnvelope {
  return {
    id,
    runId: "run-1" as RunId,
    ts: iso(offsetMs),
    path: path as Path,
    actor: "engine",
    type,
    v: 1,
    payload,
  } as unknown as EventEnvelope;
}

function baseView(overrides: Partial<RunView> = {}): RunView {
  return {
    ...emptyRunView(),
    status: "succeeded",
    runNumber: 1,
    ...overrides,
  };
}

describe("deriveTimeline", () => {
  it("computes parallel overlap, parallelism factor, slowest step, and critical path", () => {
    const snapshot: WorkflowSnapshot = {
      name: "Parallel Review",
      graph: {
        nodes: [
          { id: "start", type: "start", name: "Start" },
          { id: "fast", type: "agent", name: "Fast Lint", cli: "codex", model: "gpt-5" },
          { id: "slow", type: "agent", name: "Deep Audit", cli: "claude-code", model: "sonnet" },
          { id: "join", type: "join", name: "Join" },
          { id: "summary", type: "agent", name: "Summary", cli: "claude-code", model: "sonnet" },
        ],
        edges: [
          { id: "e1", from: "start", to: "fast" },
          { id: "e2", from: "start", to: "slow" },
          { id: "e3", from: "fast", to: "join.a" },
          { id: "e4", from: "slow", to: "join.b" },
          { id: "e5", from: "join", to: "summary" },
        ],
      },
    };

    const events: EventEnvelope[] = [
      ev(1, 0, "", "run.started"),
      ev(2, 0, "start", "node.state", {
        from: "pending",
        to: "running",
        attempt: 1,
        generation: 1,
        init: { kind: "start" },
      }),
      ev(3, 500, "start", "node.state", {
        from: "running",
        to: "succeeded",
        attempt: 1,
        generation: 1,
      }),
      // Parallel fan-out: fast runs 500..3500 (3s), slow runs 500..8500 (8s)
      ev(4, 500, "fast", "node.state", {
        from: "pending",
        to: "running",
        attempt: 1,
        generation: 1,
        init: { kind: "agent" },
      }),
      ev(5, 500, "slow", "node.state", {
        from: "pending",
        to: "running",
        attempt: 1,
        generation: 1,
        init: { kind: "agent" },
      }),
      ev(6, 3500, "fast", "node.usage", {
        attempt: 1,
        generation: 1,
        tokensIn: 800,
        tokensOut: 200,
        costUsd: 0.02,
        costSource: "reported",
      }),
      ev(7, 3500, "fast", "node.state", {
        from: "running",
        to: "succeeded",
        attempt: 1,
        generation: 1,
      }),
      ev(8, 8500, "slow", "node.usage", {
        attempt: 1,
        generation: 1,
        tokensIn: 3000,
        tokensOut: 1200,
        costUsd: 0.14,
        costSource: "reported",
      }),
      ev(9, 8500, "slow", "node.state", {
        from: "running",
        to: "succeeded",
        attempt: 1,
        generation: 1,
      }),
      ev(10, 8500, "join", "node.state", {
        from: "pending",
        to: "running",
        attempt: 1,
        generation: 1,
        init: { kind: "join" },
      }),
      ev(11, 8600, "join", "node.state", {
        from: "running",
        to: "succeeded",
        attempt: 1,
        generation: 1,
      }),
      ev(12, 8600, "summary", "node.state", {
        from: "pending",
        to: "running",
        attempt: 1,
        generation: 1,
        init: { kind: "agent" },
      }),
      ev(13, 10000, "summary", "node.usage", {
        attempt: 1,
        generation: 1,
        tokensIn: 1000,
        tokensOut: 400,
        costUsd: 0.04,
        costSource: "reported",
      }),
      ev(14, 10000, "summary", "node.state", {
        from: "running",
        to: "succeeded",
        attempt: 1,
        generation: 1,
      }),
      ev(15, 10000, "", "run.completed", { status: "success" }),
    ];

    const model = deriveTimeline({ events, view: baseView({ lastEventId: 15 }), snapshot });

    expect(model.totalWallMs).toBe(10_000);
    // Active = 500 + 3000 + 8000 + 100 + 1400 = 13000ms -> parallelism = 1.3x
    expect(model.totalActiveMs).toBe(13_000);
    expect(model.parallelismFactor).toBeCloseTo(1.3, 2);
    expect(model.totalCostUsd).toBeCloseTo(0.2, 4);
    expect(model.totalTokens).toBe(6600);
    expect(model.slowestSpan?.path).toBe("slow");
    expect(model.slowestSpan?.durationMs).toBe(8_000);

    // Critical path goes start -> slow -> join -> summary (not fast!)
    expect(model.criticalPathIds).toContain("start");
    expect(model.criticalPathIds).toContain("slow");
    expect(model.criticalPathIds).toContain("join");
    expect(model.criticalPathIds).toContain("summary");
    expect(model.criticalPathIds).not.toContain("fast");
  });

  it("distinguishes queued, active, and approval wait segments", () => {
    const events: EventEnvelope[] = [
      ev(1, 0, "", "run.started"),
      ev(2, 0, "approve_deploy", "node.state", {
        from: "pending",
        to: "ready",
        attempt: 1,
        generation: 1,
        init: { kind: "approval" },
      }),
      ev(3, 1000, "approve_deploy", "node.state", {
        from: "ready",
        to: "running",
        attempt: 1,
        generation: 1,
      }),
      ev(4, 1500, "approve_deploy", "node.state", {
        from: "running",
        to: "waiting_approval",
        attempt: 1,
        generation: 1,
      }),
      ev(5, 1500, "approve_deploy", "approval.requested", {
        message: "Deploy?",
        irreversible: true,
      }),
      ev(6, 6500, "approve_deploy", "approval.resolved", { decision: "approve", by: "human" }),
      ev(7, 6500, "approve_deploy", "node.state", {
        from: "waiting_approval",
        to: "running",
        attempt: 1,
        generation: 1,
      }),
      ev(8, 7000, "approve_deploy", "node.state", {
        from: "running",
        to: "succeeded",
        attempt: 1,
        generation: 1,
      }),
      ev(9, 7000, "", "run.completed", { status: "success" }),
    ];

    const model = deriveTimeline({ events, view: baseView({ lastEventId: 9 }), snapshot: null });
    const span = model.spans.find((s) => s.path === "approve_deploy");

    expect(span).toBeDefined();
    expect(span?.queuedWaitMs).toBe(1000);
    expect(span?.approvalWaitMs).toBe(5000);
    expect(span?.activeMs).toBe(1000);
    expect(span?.durationMs).toBe(7000);
    expect(span?.segments.map((s) => s.kind)).toEqual([
      "queued",
      "active",
      "waiting_approval",
      "active",
    ]);
  });

  it("nests loop rounds and foreach items underneath parent containers without double-counting totals", () => {
    const snapshot: WorkflowSnapshot = {
      name: "Loop & Foreach",
      graph: {
        nodes: [
          {
            id: "refine",
            type: "loop",
            name: "Refine Loop",
            body: {
              nodes: [{ id: "worker", type: "agent", name: "Worker" }],
              edges: [],
            },
          },
          {
            id: "batch",
            type: "foreach",
            name: "Batch",
            body: {
              nodes: [{ id: "item_step", type: "shell", name: "Check Item" }],
              edges: [],
            },
          },
        ],
        edges: [{ id: "e1", from: "refine", to: "batch" }],
      },
    };

    const events: EventEnvelope[] = [
      ev(1, 0, "", "run.started"),
      ev(2, 0, "refine", "node.state", {
        from: "pending",
        to: "running",
        attempt: 1,
        generation: 1,
        init: { kind: "loop" },
      }),
      ev(3, 0, "refine#1/worker", "node.state", {
        from: "pending",
        to: "running",
        attempt: 1,
        generation: 1,
        init: { kind: "agent" },
      }),
      ev(4, 2000, "refine#1/worker", "node.usage", {
        attempt: 1,
        generation: 1,
        tokensIn: 400,
        tokensOut: 100,
        costUsd: 0.05,
        costSource: "reported",
      }),
      ev(5, 2000, "refine#1/worker", "node.state", {
        from: "running",
        to: "succeeded",
        attempt: 1,
        generation: 1,
      }),
      ev(6, 2000, "refine#2/worker", "node.state", {
        from: "pending",
        to: "running",
        attempt: 1,
        generation: 1,
        init: { kind: "agent" },
      }),
      ev(7, 4500, "refine#2/worker", "node.usage", {
        attempt: 1,
        generation: 1,
        tokensIn: 500,
        tokensOut: 150,
        costUsd: 0.06,
        costSource: "reported",
      }),
      ev(8, 4500, "refine#2/worker", "node.state", {
        from: "running",
        to: "succeeded",
        attempt: 1,
        generation: 1,
      }),
      ev(9, 4500, "refine", "node.state", {
        from: "running",
        to: "succeeded",
        attempt: 1,
        generation: 1,
      }),
      ev(10, 4500, "batch", "node.state", {
        from: "pending",
        to: "running",
        attempt: 1,
        generation: 1,
        init: { kind: "foreach" },
      }),
      ev(11, 4500, "batch[0]/item_step", "node.state", {
        from: "pending",
        to: "running",
        attempt: 1,
        generation: 1,
        init: { kind: "shell" },
      }),
      ev(12, 4500, "batch[1]/item_step", "node.state", {
        from: "pending",
        to: "running",
        attempt: 1,
        generation: 1,
        init: { kind: "shell" },
      }),
      ev(13, 5500, "batch[0]/item_step", "node.state", {
        from: "running",
        to: "succeeded",
        attempt: 1,
        generation: 1,
      }),
      ev(14, 6500, "batch[1]/item_step", "node.state", {
        from: "running",
        to: "succeeded",
        attempt: 1,
        generation: 1,
      }),
      ev(15, 6500, "batch", "node.state", {
        from: "running",
        to: "succeeded",
        attempt: 1,
        generation: 1,
      }),
      ev(16, 6500, "", "run.completed", { status: "success" }),
    ];

    const model = deriveTimeline({ events, view: baseView({ lastEventId: 16 }), snapshot });

    expect(model.spans.map((s) => s.path)).toEqual([
      "refine",
      "refine#1/worker",
      "refine#2/worker",
      "batch",
      "batch[0]/item_step",
      "batch[1]/item_step",
    ]);
    const r1 = model.spans.find((s) => s.path === "refine#1/worker");
    const r2 = model.spans.find((s) => s.path === "refine#2/worker");
    const b1 = model.spans.find((s) => s.path === "batch[1]/item_step");
    expect(r1?.depth).toBe(1);
    expect(r1?.scopeBadge).toBe("Round 1");
    expect(r1?.name).toBe("Worker");
    expect(r2?.scopeBadge).toBe("Round 2");
    expect(b1?.scopeBadge).toBe("Item #2");
    expect(b1?.name).toBe("Check Item");

    // Leaf active time = 2000 + 2500 + 1000 + 2000 = 7500ms (containers excluded from sum)
    expect(model.totalActiveMs).toBe(7500);
    expect(model.totalCostUsd).toBeCloseTo(0.11, 4);
    // Slowest leaf is refine#2/worker (2500ms), not the refine container (4500ms)
    expect(model.slowestSpan?.path).toBe("refine#2/worker");
  });

  it("clips active spans and positions the playhead accurately in Replay mode", () => {
    const events: EventEnvelope[] = [
      ev(1, 0, "", "run.started"),
      ev(2, 0, "step_a", "node.state", {
        from: "pending",
        to: "running",
        attempt: 1,
        generation: 1,
        init: { kind: "agent" },
      }),
      ev(3, 4000, "step_a", "node.state", {
        from: "running",
        to: "succeeded",
        attempt: 1,
        generation: 1,
      }),
      ev(4, 4000, "step_b", "node.state", {
        from: "pending",
        to: "running",
        attempt: 1,
        generation: 1,
        init: { kind: "agent" },
      }),
      ev(5, 6000, "step_b", "node.usage", {
        attempt: 1,
        generation: 1,
        tokensIn: 100,
        tokensOut: 50,
        costUsd: 0.01,
        costSource: "reported",
      }),
      ev(6, 10000, "step_b", "node.state", {
        from: "running",
        to: "succeeded",
        attempt: 1,
        generation: 1,
      }),
      ev(7, 10000, "step_c", "node.state", {
        from: "pending",
        to: "running",
        attempt: 1,
        generation: 1,
        init: { kind: "shell" },
      }),
      ev(8, 12000, "step_c", "node.state", {
        from: "running",
        to: "succeeded",
        attempt: 1,
        generation: 1,
      }),
      ev(9, 12000, "", "run.completed", { status: "success" }),
    ];

    const model = deriveTimeline({
      events,
      view: baseView({ status: "running", lastEventId: 5 }),
      snapshot: null,
      upTo: 5,
      isReplay: true,
    });

    expect(model.isReplay).toBe(true);
    expect(model.playheadMs).toBe(BASE + 6000);
    expect(model.totalWallMs).toBe(6000);
    // Full run scale is 12000ms -> playhead sits at 50%
    expect(model.scaleDurationMs).toBe(12000);
    expect(model.playheadPct).toBeCloseTo(50, 2);

    // step_c hasn't started yet at event #5
    expect(model.spans.map((s) => s.path)).toEqual(["step_a", "step_b"]);
    const stepB = model.spans.find((s) => s.path === "step_b");
    expect(stepB?.durationMs).toBe(2000);
    expect(stepB?.clippedAtPlayhead).toBe(true);
    expect(stepB?.inProgress).toBe(true);
  });

  it("handles 0-duration runs and in-progress live runs without NaN or division by zero", () => {
    const instantEvents: EventEnvelope[] = [
      ev(1, 0, "", "run.started"),
      ev(2, 0, "start", "node.state", {
        from: "pending",
        to: "running",
        attempt: 1,
        generation: 1,
        init: { kind: "start" },
      }),
      ev(3, 0, "start", "node.state", {
        from: "running",
        to: "succeeded",
        attempt: 1,
        generation: 1,
      }),
      ev(4, 0, "", "run.completed", { status: "success" }),
    ];

    const instant = deriveTimeline({
      events: instantEvents,
      view: baseView({ lastEventId: 4 }),
      snapshot: null,
    });
    expect(instant.totalWallMs).toBe(0);
    expect(instant.parallelismFactor).toBe(0);
    expect(instant.spans[0]?.widthPct).toBe(0);
    expect(Number.isNaN(instant.spans[0]?.offsetPct)).toBe(false);

    const liveEvents: EventEnvelope[] = [
      ev(1, 0, "", "run.started"),
      ev(2, 1000, "coder", "node.state", {
        from: "pending",
        to: "running",
        attempt: 1,
        generation: 1,
        init: { kind: "agent" },
      }),
    ];
    const live = deriveTimeline({
      events: liveEvents,
      view: baseView({ status: "running", lastEventId: 2 }),
      snapshot: null,
      nowMs: BASE + 5000,
    });
    expect(live.totalWallMs).toBe(5000);
    expect(live.spans[0]?.durationMs).toBe(4000);
    expect(live.spans[0]?.inProgress).toBe(true);
  });
});
