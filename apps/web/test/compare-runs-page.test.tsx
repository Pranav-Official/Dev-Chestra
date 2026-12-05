import type { BootstrapResponse, RunDetailResponse, RunSummary } from "@devchestra/api";
import { type ExecView, emptyRunView, type Path, type RunId } from "@devchestra/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../src/api/client.js";
import { CompareRunsPage } from "../src/pages/CompareRunsPage.js";
import { ProjectRunsPage } from "../src/pages/ProjectRunsPage.js";

const BASE = Date.parse("2026-11-01T14:00:00.000Z");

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
    model: "sonnet",
    resolvedConfigHash: null,
    inputsHash: null,
    startedAt: BASE,
    endedAt: BASE + 5000,
    tokensIn: 1000,
    tokensOut: 500,
    costUsd: 0.08,
    attemptTokensIn: 1000,
    attemptTokensOut: 500,
    attemptCostUsd: 0.08,
    workspaceDir: null,
    branch: null,
    workspaceCommitted: null,
    lastValidationErrors: [],
    lastTranscript: null,
    lastError: null,
    ...overrides,
  };
}

const RUN_SUMMARY_1: RunSummary = {
  id: "run-1" as RunId,
  projectId: "proj-1",
  projectName: "Alpha",
  workflowId: "wf-1",
  workflowName: "Code Review",
  runNumber: 1,
  kind: "run",
  status: "succeeded",
  createdAt: BASE,
  startedAt: BASE,
  endedAt: BASE + 15_000,
  pauseReason: null,
  costUsd: 0.24,
  tokens: 6000,
  activeMs: 15_000,
};

const RUN_SUMMARY_2: RunSummary = {
  id: "run-2" as RunId,
  projectId: "proj-1",
  projectName: "Alpha",
  workflowId: "wf-1",
  workflowName: "Code Review",
  runNumber: 2,
  kind: "run",
  status: "succeeded",
  createdAt: BASE + 60_000,
  startedAt: BASE + 60_000,
  endedAt: BASE + 70_000,
  pauseReason: null,
  costUsd: 0.14,
  tokens: 4200,
  activeMs: 10_000,
};

const DETAIL_1: RunDetailResponse = {
  run: RUN_SUMMARY_1,
  view: {
    ...emptyRunView(),
    status: "succeeded",
    runNumber: 1,
    budget: { usd: 0.24, tokens: 6000, activeMs: 15_000, supervisorUsd: 0 },
    executions: {
      analyze: makeExec("analyze", {
        cli: "claude-code",
        model: "claude-sonnet-4-5",
        startedAt: BASE,
        endedAt: BASE + 15_000,
        costUsd: 0.24,
        tokensIn: 4000,
        tokensOut: 2000,
        recordedOutput: {
          attempt: 1,
          generation: 1,
          outputId: "out-1",
          outputHash: "hash-a",
          eventId: 3,
        },
      }),
    },
    lastEventId: 3,
  },
  snapshot: {
    version: 1,
    id: "wf-1",
    name: "Code Review",
    graph: {
      nodes: [
        {
          id: "analyze",
          type: "agent",
          name: "Analyze Code",
          cli: "claude-code",
          model: "claude-sonnet-4-5",
        },
      ],
      edges: [],
    },
  } as unknown as RunDetailResponse["snapshot"],
  watermark: 0,
  workspace: null,
};

const DETAIL_2: RunDetailResponse = {
  run: RUN_SUMMARY_2,
  view: {
    ...emptyRunView(),
    status: "succeeded",
    runNumber: 2,
    budget: { usd: 0.14, tokens: 4200, activeMs: 10_000, supervisorUsd: 0 },
    executions: {
      analyze: makeExec("analyze", {
        cli: "codex",
        model: "gpt-5",
        startedAt: BASE + 60_000,
        endedAt: BASE + 70_000,
        costUsd: 0.14,
        tokensIn: 3000,
        tokensOut: 1200,
        recordedOutput: {
          attempt: 1,
          generation: 1,
          outputId: "out-2",
          outputHash: "hash-b",
          eventId: 3,
        },
      }),
    },
    lastEventId: 3,
  },
  snapshot: {
    version: 1,
    id: "wf-1",
    name: "Code Review",
    graph: {
      nodes: [{ id: "analyze", type: "agent", name: "Analyze Code", cli: "codex", model: "gpt-5" }],
      edges: [],
    },
  } as unknown as RunDetailResponse["snapshot"],
  watermark: 0,
  workspace: null,
};

const BOOTSTRAP: BootstrapResponse = {
  version: "0.1.0",
  instanceId: "inst-1",
  projects: [
    { id: "proj-1", name: "Alpha", path: "/tmp/alpha", kind: "git", missing: false, addedAt: BASE },
  ],
  counts: { runs: 2, activeRuns: 0, inbox: 0 },
  providers: ["claude-code", "codex"],
  clis: [],
  settings: { server: { port: 4318 }, defaults: { agentTimeoutMin: 15, shellTimeoutMin: 5 } },
};

function renderWithQuery(initialEntry: string) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <Routes>
          <Route path="/p/:pid/compare" element={<CompareRunsPage />} />
          <Route path="/p/:pid/runs" element={<ProjectRunsPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("CompareRunsPage", () => {
  it("renders headline deltas, aligned node rows, auto-expanded JSON output diff, and swaps runs", async () => {
    vi.spyOn(api, "bootstrap").mockResolvedValue(BOOTSTRAP);
    vi.spyOn(api, "listRuns").mockResolvedValue({
      items: [RUN_SUMMARY_2, RUN_SUMMARY_1],
      nextCursor: null,
    });
    vi.spyOn(api, "getRun").mockImplementation(async (runId) =>
      runId === "run-1" ? DETAIL_1 : DETAIL_2,
    );
    vi.spyOn(api, "getRunOutput").mockImplementation(async (_runId, outputId) => ({
      id: outputId,
      hash: outputId === "out-1" ? "hash-a" : "hash-b",
      bytes: 64,
      truncated: false,
      contentType: "json",
      data:
        outputId === "out-1"
          ? { score: 78, verdict: "needs_work" }
          : { score: 95, verdict: "approved", checksPassed: 12 },
    }));

    renderWithQuery("/p/proj-1/compare?a=run-1&b=run-2");

    await waitFor(() => expect(screen.getByTestId("compare-headlines")).toBeInTheDocument());

    expect(screen.getByTestId("compare-delta-wall")).toHaveTextContent("−5s (−33%)");
    expect(screen.getByTestId("compare-delta-cost")).toHaveTextContent("−$0.10 (−42%)");
    expect(screen.getByTestId("compare-node-analyze")).toBeInTheDocument();

    // Auto-expanded JSON diff shows changed and added paths
    await waitFor(() =>
      expect(screen.getByTestId("compare-diff-list-analyze")).toBeInTheDocument(),
    );
    expect(screen.getByTestId("compare-diff-list-analyze")).toHaveTextContent("checksPassed");
    expect(screen.getByTestId("compare-diff-list-analyze")).toHaveTextContent("score");

    // Swap button reverses Run A and Run B
    fireEvent.click(screen.getByTestId("compare-swap-btn"));
    await waitFor(() =>
      expect(screen.getByTestId("compare-delta-wall")).toHaveTextContent("+5s (+50%)"),
    );

    // Picking a different run from dropdown updates selection
    fireEvent.change(screen.getByTestId("compare-select-a"), { target: { value: "run-1" } });
    fireEvent.change(screen.getByTestId("compare-select-b"), { target: { value: "run-2" } });
    await waitFor(() =>
      expect(screen.getByTestId("compare-delta-wall")).toHaveTextContent("−5s (−33%)"),
    );
  });

  it("auto-suggests the previous run of the same workflow when only ?a= is provided", async () => {
    vi.spyOn(api, "bootstrap").mockResolvedValue(BOOTSTRAP);
    vi.spyOn(api, "listRuns").mockResolvedValue({
      items: [RUN_SUMMARY_2, RUN_SUMMARY_1],
      nextCursor: null,
    });
    vi.spyOn(api, "getRun").mockImplementation(async (runId) =>
      runId === "run-1" ? DETAIL_1 : DETAIL_2,
    );
    vi.spyOn(api, "getRunOutput").mockResolvedValue({
      id: "out-1",
      hash: "h",
      bytes: 12,
      truncated: false,
      contentType: "json",
      data: { ok: true },
    });

    renderWithQuery("/p/proj-1/compare?a=run-2");

    await waitFor(() => expect(screen.getByTestId("compare-headlines")).toBeInTheDocument());
    expect(screen.getByTestId("compare-select-a")).toHaveValue("run-2");
    expect(screen.getByTestId("compare-select-b")).toHaveValue("run-1");
  });

  it("shows empty state when project has fewer than two runs", async () => {
    vi.spyOn(api, "bootstrap").mockResolvedValue(BOOTSTRAP);
    vi.spyOn(api, "listRuns").mockResolvedValue({
      items: [RUN_SUMMARY_1],
      nextCursor: null,
    });

    renderWithQuery("/p/proj-1/compare");

    await waitFor(() => expect(screen.getByTestId("compare-empty")).toBeInTheDocument());
    expect(screen.getByTestId("compare-empty")).toHaveTextContent("at least two runs");
  });

  it("shows error state when loading a run fails", async () => {
    vi.spyOn(api, "bootstrap").mockResolvedValue(BOOTSTRAP);
    vi.spyOn(api, "listRuns").mockResolvedValue({
      items: [RUN_SUMMARY_2, RUN_SUMMARY_1],
      nextCursor: null,
    });
    vi.spyOn(api, "getRun").mockRejectedValue(new Error("Server unreachable"));

    renderWithQuery("/p/proj-1/compare?a=run-1&b=run-2");

    await waitFor(() => expect(screen.getByText(/Server unreachable/)).toBeInTheDocument());
  });
});

describe("ProjectRunsPage compare selection flow", () => {
  it("toggles compare checkboxes and shows the Compare Run #1 vs Run #2 action bar", async () => {
    vi.spyOn(api, "bootstrap").mockResolvedValue(BOOTSTRAP);
    vi.spyOn(api, "listRuns").mockResolvedValue({
      items: [RUN_SUMMARY_2, RUN_SUMMARY_1],
      nextCursor: null,
    });

    renderWithQuery("/p/proj-1/runs");

    await waitFor(() => expect(screen.getByTestId("compare-runs-toggle")).toBeInTheDocument());

    fireEvent.click(screen.getByTestId("compare-runs-toggle"));
    fireEvent.click(screen.getByTestId("compare-check-run-2"));
    fireEvent.click(screen.getByTestId("compare-check-run-1"));

    const goLink = screen.getByTestId("runs-compare-go");
    expect(goLink).toHaveTextContent("Compare Run #1 vs Run #2");
    expect(goLink).toHaveAttribute("href", "/p/proj-1/compare?a=run-1&b=run-2");
  });
});
