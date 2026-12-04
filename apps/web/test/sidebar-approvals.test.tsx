import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { Sidebar } from "../src/shell/Sidebar.js";

function mountSidebar(initialEntries = ["/"]) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={initialEntries}>
        <Sidebar />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function jsonResponse(body: unknown) {
  return {
    ok: true,
    status: 200,
    headers: new Headers({ "X-DevChestra-Api": "1" }),
    text: async () => JSON.stringify(body),
    json: async () => body,
  } as unknown as Response;
}

const BOOTSTRAP = {
  version: "0.1.0",
  instanceId: "inst-1",
  projects: [
    {
      id: "proj-1",
      name: "SupplyAtlas-Core",
      path: "/tmp/SupplyAtlas-Core",
      kind: "git",
      missing: false,
      addedAt: 0,
    },
  ],
  counts: { runs: 12, activeRuns: 1, inbox: 1 },
  providers: [],
  clis: [],
  settings: { server: { port: 4821 }, defaults: { agentTimeoutMin: 10, shellTimeoutMin: 5 } },
};

describe("Sidebar needs-approval warning", () => {
  it("shows a prominent warning panel above Currently running when approvals are pending", async () => {
    const runId = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const activeRunId = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
    globalThis.fetch = vi.fn(async (url: string) => {
      const u = String(url);
      if (u.includes("/api/bootstrap")) return jsonResponse(BOOTSTRAP);
      if (u.includes("/api/approvals")) {
        return jsonResponse({
          items: [
            {
              runId,
              path: "deploy_gate",
              nodeId: "deploy_gate",
              projectId: "proj-1",
              runNumber: 42,
              status: "waiting_approval",
              message: "Approve production rollout to us-east-1",
              criteria: null,
              irreversible: true,
              requestedAt: Date.now(),
              attempt: 1,
              generation: 1,
              requestId: "req-1",
              expectedAttempt: 1,
              expectedGeneration: 1,
              requestEventId: 9,
            },
          ],
          nextCursor: null,
        });
      }
      if (u.includes("status=running")) {
        return jsonResponse({
          items: [
            {
              id: activeRunId,
              projectId: "proj-1",
              projectName: "SupplyAtlas-Core",
              workflowId: "wf-build",
              workflowName: "Build",
              runNumber: 43,
              kind: "run",
              status: "running",
              createdAt: Date.now(),
              startedAt: Date.now(),
              endedAt: null,
              pauseReason: null,
              costUsd: 0,
              tokens: 0,
              activeMs: 0,
            },
          ],
          nextCursor: null,
        });
      }
      if (u.includes("/workflows?")) {
        return jsonResponse({
          items: [{ id: "wf-deploy", name: "Deploy", valid: true, updatedAt: 0 }],
          nextCursor: null,
        });
      }
      if (u.includes("/workflow-groups")) {
        return jsonResponse({
          document: { version: 1, groups: [], memberships: {} },
          etag: "a".repeat(64),
        });
      }
      if (u.includes("/run-summaries")) {
        return jsonResponse({
          items: [
            {
              id: runId,
              projectId: "proj-1",
              projectName: "SupplyAtlas-Core",
              workflowId: "wf-deploy",
              workflowName: "Deploy",
              runNumber: 42,
              kind: "run",
              status: "waiting_approval",
              createdAt: Date.now(),
              startedAt: Date.now(),
              endedAt: null,
              pauseReason: null,
              costUsd: 0,
              tokens: 0,
              activeMs: 0,
            },
          ],
          nextCursor: null,
        });
      }
      return jsonResponse({});
    }) as unknown as typeof fetch;

    mountSidebar();

    const panel = await screen.findByTestId("sidebar-approvals");
    expect(panel).toHaveTextContent("Needs approval");
    expect(panel).toHaveTextContent("Run #42");
    expect(panel).toHaveTextContent("SupplyAtlas-Core");
    expect(panel).toHaveTextContent("Approve production rollout to us-east-1");

    const link = panel.querySelector("a");
    expect(link?.getAttribute("href")).toBe(`/p/proj-1/r/${runId}?path=deploy_gate`);

    // Also verifies workflow-level waiting_approval badge appears in the tree.
    await waitFor(() => {
      expect(screen.getByTitle("1 run waiting for approval")).toBeInTheDocument();
    });
  });

  it("hides the warning panel when there are no pending approvals", async () => {
    globalThis.fetch = vi.fn(async (url: string) => {
      const u = String(url);
      if (u.includes("/api/bootstrap")) return jsonResponse(BOOTSTRAP);
      if (u.includes("/api/approvals")) return jsonResponse({ items: [], nextCursor: null });
      if (u.includes("status=running")) return jsonResponse({ items: [], nextCursor: null });
      if (u.includes("/workflows?")) return jsonResponse({ items: [], nextCursor: null });
      if (u.includes("/workflow-groups")) {
        return jsonResponse({ document: { version: 1, groups: [], memberships: {} }, etag: "1" });
      }
      if (u.includes("/run-summaries")) return jsonResponse({ items: [], nextCursor: null });
      return jsonResponse({});
    }) as unknown as typeof fetch;

    mountSidebar();

    await waitFor(() => expect(screen.getByText("SupplyAtlas-Core")).toBeInTheDocument());
    expect(screen.queryByTestId("sidebar-approvals")).not.toBeInTheDocument();
  });
});
