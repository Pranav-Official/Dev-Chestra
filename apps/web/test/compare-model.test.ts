import type { RunDetailResponse } from "@devchestra/api";
import {
  type EventEnvelope,
  type ExecView,
  emptyRunView,
  type Path,
  type RunId,
  type RunView,
} from "@devchestra/core";
import { describe, expect, it } from "vitest";
import {
  classifyStatusChange,
  compareRuns,
  computeLowerIsBetterDelta,
  diffJsonValues,
} from "../src/run/compareModel.js";

const BASE = Date.parse("2026-11-01T12:00:00.000Z");

function makeExec(path: string, overrides: Partial<ExecView> = {}): ExecView {
  return {
    path: path as Path,
    nodeId: path,
    status: "succeeded",
    attempt: 1,
    generation: 1,
    kind: "agent",
    gateDecision: null,
    joinResolution: null,
    approvalRequest: null,
    approvalDecision: null,
    decision: null,
    loop: null,
    workflow: null,
    foreach: null,
    requiresAcceptedResult: false,
    acceptedResult: null,
    recordedOutput: null,
    processSpawned: null,
    processStopped: null,
    workspaceFinalized: null,
    validationAttempts: 0,
    crashAttempts: 0,
    mode: "fresh",
    cli: "claude-code",
    sessionId: null,
    sessionCwd: null,
    model: "claude-sonnet-4-5",
    resolvedConfigHash: null,
    inputsHash: null,
    startedAt: BASE,
    endedAt: BASE + 5000,
    tokensIn: 1000,
    tokensOut: 500,
    costUsd: 0.05,
    attemptTokensIn: 1000,
    attemptTokensOut: 500,
    attemptCostUsd: 0.05,
    workspaceDir: null,
    branch: null,
    workspaceCommitted: null,
    lastValidationErrors: [],
    lastTranscript: null,
    lastError: null,
    ...overrides,
  };
}

function makeRunDetail(
  id: string,
  runNumber: number,
  nodes: { id: string; type: string; name: string; cli?: string; model?: string }[],
  executions: Record<string, ExecView>,
  overrides: {
    status?: RunView["status"];
    startedAt?: number;
    endedAt?: number;
    activeMs?: number;
    costUsd?: number;
    tokens?: number;
  } = {},
): RunDetailResponse {
  const status = overrides.status ?? "succeeded";
  const costUsd = overrides.costUsd ?? 0.1;
  const tokens = overrides.tokens ?? 3000;
  const activeMs = overrides.activeMs ?? 10_000;
  return {
    run: {
      id: id as RunId,
      projectId: "proj-1",
      projectName: "DevChestra",
      workflowId: "wf-review",
      workflowName: "PR Review",
      runNumber,
      kind: "run",
      status,
      createdAt: BASE,
      startedAt: overrides.startedAt ?? BASE,
      endedAt: overrides.endedAt ?? BASE + 10_000,
      pauseReason: null,
      costUsd,
      tokens,
      activeMs,
    },
    view: {
      ...emptyRunView(),
      status,
      runNumber,
      executions,
      budget: { usd: costUsd, tokens, activeMs, supervisorUsd: 0 },
      lastEventId: 10,
    },
    snapshot: {
      version: 1,
      id: "wf-review",
      name: "PR Review",
      graph: { nodes, edges: [] },
    } as unknown as RunDetailResponse["snapshot"],
    watermark: 10,
    workspace: null,
  };
}

describe("diffJsonValues", () => {
  it("detects added, removed, and changed nested object and array paths", () => {
    const before = {
      score: 72,
      approved: false,
      summary: { bugs: 3, legacyField: "old" },
      tags: ["perf", "security"],
    };
    const after = {
      score: 94,
      approved: true,
      summary: { bugs: 0, coverage: 98.5 },
      tags: ["perf", "reliability", "a11y"],
    };

    const diff = diffJsonValues(before, after);
    expect(diff.truncated).toBe(false);
    expect(diff.addedCount).toBe(2); // summary.coverage, tags[2]
    expect(diff.removedCount).toBe(1); // summary.legacyField
    expect(diff.changedCount).toBe(4); // approved, score, summary.bugs, tags[1]

    expect(diff.entries).toEqual(
      expect.arrayContaining([
        { path: "score", kind: "changed", before: 72, after: 94 },
        { path: "approved", kind: "changed", before: false, after: true },
        { path: "summary.bugs", kind: "changed", before: 3, after: 0 },
        { path: "summary.legacyField", kind: "removed", before: "old" },
        { path: "summary.coverage", kind: "added", after: 98.5 },
        { path: "tags[1]", kind: "changed", before: "security", after: "reliability" },
        { path: "tags[2]", kind: "added", after: "a11y" },
      ]),
    );
  });

  it("returns zero entries for deeply identical values", () => {
    const a = { nested: { list: [1, { ok: true, x: null }] } };
    const b = { nested: { list: [1, { x: null, ok: true }] } };
    const diff = diffJsonValues(a, b);
    expect(diff.entries).toHaveLength(0);
  });
});

describe("delta & status classification", () => {
  it("classifies lower duration/cost as improved and higher as regressed", () => {
    const faster = computeLowerIsBetterDelta(20_000, 14_400);
    expect(faster.delta).toBe(-5600);
    expect(faster.pctChange).toBeCloseTo(-28, 1);
    expect(faster.direction).toBe("improved");

    const pricier = computeLowerIsBetterDelta(0.1, 0.15);
    expect(pricier.delta).toBeCloseTo(0.05, 4);
    expect(pricier.pctChange).toBeCloseTo(50, 1);
    expect(pricier.direction).toBe("regressed");

    const zeroBase = computeLowerIsBetterDelta(0, 0.02);
    expect(zeroBase.pctChange).toBeNull();
    expect(zeroBase.direction).toBe("regressed");
  });

  it("classifies status transitions accurately", () => {
    expect(classifyStatusChange("succeeded", "failed")).toBe("regressed");
    expect(classifyStatusChange("failed", "succeeded")).toBe("improved");
    expect(classifyStatusChange("succeeded", "succeeded")).toBe("same");
    expect(classifyStatusChange(null, "succeeded")).toBe("added");
    expect(classifyStatusChange("succeeded", null)).toBe("removed");
  });
});

describe("compareRuns", () => {
  it("aligns evolved workflow graphs, detects provider changes, regressions, improvements, and param diffs", () => {
    const detailA = makeRunDetail(
      "run-a",
      1,
      [
        { id: "analyze", type: "agent", name: "Analyze", cli: "claude-code", model: "sonnet" },
        { id: "legacy_lint", type: "shell", name: "Legacy Lint" },
        { id: "review", type: "agent", name: "Review", cli: "claude-code", model: "sonnet" },
      ],
      {
        analyze: makeExec("analyze", {
          status: "succeeded",
          startedAt: BASE,
          endedAt: BASE + 10_000,
          costUsd: 0.12,
          tokensIn: 2000,
          tokensOut: 1000,
          recordedOutput: {
            attempt: 1,
            generation: 1,
            outputId: "out-a1",
            outputHash: "h1",
            eventId: 4,
          },
        }),
        legacy_lint: makeExec("legacy_lint", {
          kind: "shell",
          cli: null,
          model: null,
          status: "succeeded",
          startedAt: BASE + 10_000,
          endedAt: BASE + 12_000,
          costUsd: 0,
          tokensIn: 0,
          tokensOut: 0,
        }),
        review: makeExec("review", {
          status: "failed",
          startedAt: BASE + 12_000,
          endedAt: BASE + 16_000,
          costUsd: 0.08,
          tokensIn: 1500,
          tokensOut: 500,
        }),
      },
      {
        status: "failed",
        startedAt: BASE,
        endedAt: BASE + 16_000,
        activeMs: 16_000,
        costUsd: 0.2,
        tokens: 5000,
      },
    );

    const detailB = makeRunDetail(
      "run-b",
      2,
      [
        { id: "analyze", type: "agent", name: "Analyze", cli: "codex", model: "gpt-5" },
        { id: "review", type: "agent", name: "Review", cli: "claude-code", model: "sonnet" },
        { id: "security", type: "agent", name: "Security Scan", cli: "codex", model: "gpt-5" },
      ],
      {
        analyze: makeExec("analyze", {
          status: "succeeded",
          cli: "codex",
          model: "gpt-5",
          startedAt: BASE,
          endedAt: BASE + 6_000,
          costUsd: 0.07,
          tokensIn: 1400,
          tokensOut: 600,
          recordedOutput: {
            attempt: 1,
            generation: 1,
            outputId: "out-b1",
            outputHash: "h2",
            eventId: 4,
          },
        }),
        review: makeExec("review", {
          status: "succeeded",
          startedAt: BASE + 6_000,
          endedAt: BASE + 10_000,
          costUsd: 0.06,
          tokensIn: 1200,
          tokensOut: 400,
        }),
        security: makeExec("security", {
          status: "succeeded",
          cli: "codex",
          model: "gpt-5",
          startedAt: BASE + 10_000,
          endedAt: BASE + 12_000,
          costUsd: 0.03,
          tokensIn: 800,
          tokensOut: 200,
        }),
      },
      {
        status: "succeeded",
        startedAt: BASE,
        endedAt: BASE + 12_000,
        activeMs: 12_000,
        costUsd: 0.16,
        tokens: 4600,
      },
    );

    const eventsA: EventEnvelope[] = [
      {
        id: 1,
        runId: "run-a" as RunId,
        ts: new Date(BASE).toISOString(),
        path: "" as Path,
        actor: "engine",
        type: "run.created",
        v: 1,
        payload: {
          workflowId: "wf-review",
          workflowHash: "w1",
          runNumber: 1,
          params: { branch: "main", strict: false },
          budgets: {},
          kind: "run",
        },
      } as unknown as EventEnvelope,
    ];
    const eventsB: EventEnvelope[] = [
      {
        id: 1,
        runId: "run-b" as RunId,
        ts: new Date(BASE).toISOString(),
        path: "" as Path,
        actor: "engine",
        type: "run.created",
        v: 1,
        payload: {
          workflowId: "wf-review",
          workflowHash: "w2",
          runNumber: 2,
          params: { branch: "main", strict: true },
          budgets: {},
          kind: "run",
        },
      } as unknown as EventEnvelope,
    ];

    const cmp = compareRuns(
      { detail: detailA, events: eventsA, outputs: { analyze: { issues: 4 } } },
      { detail: detailB, events: eventsB, outputs: { analyze: { issues: 1, fixed: true } } },
    );

    expect(cmp.statusChange).toBe("improved");
    expect(cmp.wallDuration.delta).toBe(-4000);
    expect(cmp.wallDuration.direction).toBe("improved");
    expect(cmp.costUsd.delta).toBeCloseTo(-0.04, 4);
    expect(cmp.tokens.delta).toBe(-400);
    expect(cmp.paramDiff.entries).toEqual([
      { path: "strict", kind: "changed", before: false, after: true },
    ]);

    const analyze = cmp.nodes.find((n) => n.path === "analyze");
    const legacy = cmp.nodes.find((n) => n.path === "legacy_lint");
    const review = cmp.nodes.find((n) => n.path === "review");
    const security = cmp.nodes.find((n) => n.path === "security");

    expect(analyze?.providerChanged).toBe(true);
    expect(analyze?.providerA).toEqual({ cli: "claude-code", model: "claude-sonnet-4-5" });
    expect(analyze?.providerB).toEqual({ cli: "codex", model: "gpt-5" });
    expect(analyze?.outputChanged).toBe(true);
    expect(analyze?.outputDiff?.entries).toHaveLength(2);

    expect(legacy?.presence).toBe("only_a");
    expect(legacy?.statusChange).toBe("removed");

    expect(review?.statusChange).toBe("improved");

    expect(security?.presence).toBe("only_b");
    expect(security?.statusChange).toBe("added");

    expect(cmp.summary.improvements).toBe(1);
    expect(cmp.summary.addedNodes).toBe(1);
    expect(cmp.summary.removedNodes).toBe(1);
    expect(cmp.summary.providerChanges).toBe(1);
    expect(cmp.summary.outputChanges).toBe(1);
  });
});
