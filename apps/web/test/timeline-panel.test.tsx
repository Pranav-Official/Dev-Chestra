import {
  type EventEnvelope,
  emptyRunView,
  type Path,
  type RunId,
  type RunView,
} from "@devchestra/core";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { WorkflowSnapshot } from "../src/run/RunCanvas.js";
import { TimelinePanel } from "../src/run/TimelinePanel.js";

const BASE = Date.parse("2026-11-01T10:00:00.000Z");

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
    ts: new Date(BASE + offsetMs).toISOString(),
    path: path as Path,
    actor: "engine",
    type,
    v: 1,
    payload,
  } as unknown as EventEnvelope;
}

const SNAPSHOT: WorkflowSnapshot = {
  name: "Build & Verify",
  graph: {
    nodes: [
      { id: "start", type: "start", name: "Start" },
      { id: "lint", type: "shell", name: "Lint" },
      { id: "audit", type: "agent", name: "Security Audit", cli: "claude-code", model: "sonnet" },
      { id: "deploy", type: "shell", name: "Deploy" },
    ],
    edges: [
      { id: "e1", from: "start", to: "lint" },
      { id: "e2", from: "start", to: "audit" },
      { id: "e3", from: "lint", to: "deploy" },
      { id: "e4", from: "audit", to: "deploy" },
    ],
  },
};

const EVENTS: EventEnvelope[] = [
  ev(1, 0, "", "run.started"),
  ev(2, 0, "start", "node.state", {
    from: "pending",
    to: "running",
    attempt: 1,
    generation: 1,
    init: { kind: "start" },
  }),
  ev(3, 200, "start", "node.state", {
    from: "running",
    to: "succeeded",
    attempt: 1,
    generation: 1,
  }),
  ev(4, 200, "lint", "node.state", {
    from: "pending",
    to: "running",
    attempt: 1,
    generation: 1,
    init: { kind: "shell" },
  }),
  ev(5, 200, "audit", "node.state", {
    from: "pending",
    to: "running",
    attempt: 1,
    generation: 1,
    init: { kind: "agent" },
  }),
  ev(6, 2200, "lint", "node.state", {
    from: "running",
    to: "succeeded",
    attempt: 1,
    generation: 1,
  }),
  ev(7, 8200, "audit", "node.usage", {
    attempt: 1,
    generation: 1,
    tokensIn: 1200,
    tokensOut: 600,
    costUsd: 0.12,
    costSource: "reported",
  }),
  ev(8, 8200, "audit", "node.state", {
    from: "running",
    to: "succeeded",
    attempt: 1,
    generation: 1,
  }),
  ev(9, 8200, "deploy", "node.state", {
    from: "pending",
    to: "running",
    attempt: 1,
    generation: 1,
    init: { kind: "shell" },
  }),
  ev(10, 9200, "deploy", "node.state", {
    from: "running",
    to: "failed",
    attempt: 1,
    generation: 1,
  }),
  ev(11, 9200, "", "run.completed", { status: "failed" }),
];

const VIEW: RunView = {
  ...emptyRunView(),
  status: "failed",
  runNumber: 4,
  lastEventId: 11,
};

describe("TimelinePanel", () => {
  it("renders summary metrics, waterfall bars, filters, and selects clicked nodes", () => {
    const onSelectPath = vi.fn();
    render(
      <TimelinePanel
        events={EVENTS}
        view={VIEW}
        snapshot={SNAPSHOT}
        selectedPath="lint"
        isReplay={false}
        onSelectPath={onSelectPath}
      />,
    );

    expect(screen.getByTestId("tl-wall-duration")).toHaveTextContent("9.2s");
    expect(screen.getByTestId("tl-total-cost")).toHaveTextContent("$0.12");
    expect(screen.getByTestId("tl-slowest-pill")).toHaveTextContent("Security Audit");

    expect(screen.getByTestId("timeline-row-lint")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("timeline-row-audit")).toHaveAttribute("data-critical", "true");
    expect(screen.getByTestId("timeline-row-lint")).toHaveAttribute("data-critical", "false");

    // Click a waterfall bar
    fireEvent.click(screen.getByTestId("timeline-row-audit"));
    expect(onSelectPath).toHaveBeenCalledWith("audit");

    // Filter to Failed -> only deploy remains
    fireEvent.click(screen.getByTestId("tl-filter-failed"));
    expect(screen.getByTestId("timeline-row-deploy")).toBeInTheDocument();
    expect(screen.queryByTestId("timeline-row-audit")).toBeNull();

    // Filter to Critical path -> start, audit, deploy (not lint)
    fireEvent.click(screen.getByTestId("tl-filter-critical"));
    expect(screen.getByTestId("timeline-row-audit")).toBeInTheDocument();
    expect(screen.queryByTestId("timeline-row-lint")).toBeNull();

    // Click slowest pill
    fireEvent.click(screen.getByTestId("tl-slowest-pill"));
    expect(onSelectPath).toHaveBeenLastCalledWith("audit");
  });

  it("renders the replay playhead when in replay mode", () => {
    render(
      <TimelinePanel
        events={EVENTS}
        view={{ ...VIEW, status: "running", lastEventId: 6 }}
        snapshot={SNAPSHOT}
        selectedPath={null}
        upTo={6}
        isReplay={true}
        onSelectPath={vi.fn()}
      />,
    );

    expect(screen.getByTestId("timeline-playhead")).toBeInTheDocument();
    expect(screen.getByTestId("timeline-playhead-label")).toHaveTextContent("2.2s");
    // Deploy has not started yet at event #6
    expect(screen.queryByTestId("timeline-row-deploy")).toBeNull();
  });

  it("shows an empty state when no spans exist", () => {
    render(
      <TimelinePanel
        events={[]}
        view={emptyRunView()}
        snapshot={null}
        selectedPath={null}
        isReplay={false}
        onSelectPath={vi.fn()}
      />,
    );

    expect(screen.getByTestId("timeline-empty")).toBeInTheDocument();
  });
});
