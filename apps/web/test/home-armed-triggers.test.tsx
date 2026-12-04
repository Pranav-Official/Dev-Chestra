import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { HomePage } from "../src/pages/HomePage.js";

function mountHome() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <HomePage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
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
  counts: { runs: 2, activeRuns: 0, inbox: 0 },
  providers: [],
  clis: [],
  settings: { server: { port: 4821 }, defaults: { agentTimeoutMin: 10, shellTimeoutMin: 5 } },
};

describe("HomePage armed triggers section", () => {
  it("lists armed agent polling, shell polling, and webhook triggers and disarms on click", async () => {
    let armed = {
      polling: [
        {
          kind: "polling" as const,
          projectId: "proj-1",
          projectName: "SupplyAtlas-Core",
          workflowId: "pr-agent",
          workflowName: "PR Agent Watcher",
          probeType: "agent" as const,
          state: "current" as const,
          intervalSeconds: 300,
          armedAt: Date.now() - 60_000,
          nextDueAt: Date.now() + 240_000,
          lastTickAt: Date.now() - 10_000,
          lastOutcome: "triggered" as const,
          lastRunId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
          consecutiveFailures: 0,
          lastError: null,
          refreshError: null,
        },
        {
          kind: "polling" as const,
          projectId: "proj-1",
          projectName: "SupplyAtlas-Core",
          workflowId: "ci-poll",
          workflowName: "CI Status Poller",
          probeType: "shell" as const,
          state: "failing" as const,
          intervalSeconds: 30,
          armedAt: Date.now() - 120_000,
          nextDueAt: Date.now() + 20_000,
          lastTickAt: Date.now() - 15_000,
          lastOutcome: "failed" as const,
          lastRunId: null,
          consecutiveFailures: 2,
          lastError: "gh api rate limit exceeded",
          refreshError: null,
        },
      ],
      webhooks: [
        {
          kind: "webhook" as const,
          projectId: "proj-1",
          projectName: "SupplyAtlas-Core",
          workflowId: "gh-hook",
          workflowName: "GitHub Issue Triage",
          hookId: "whk_abc123",
          url: "https://hooks.example.com/webhooks/whk_abc123",
          state: "stale" as const,
          armedAt: Date.now() - 30_000,
          lastDeliveryAt: null,
          refreshError: null,
        },
      ],
    };

    const disarmCalls: string[] = [];
    globalThis.fetch = vi.fn(async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/api/bootstrap")) return jsonResponse(BOOTSTRAP);
      if (u.includes("/api/runs")) return jsonResponse({ items: [], nextCursor: null });
      if (u.includes("/api/approvals")) return jsonResponse({ items: [], nextCursor: null });
      if (u.includes("/api/triggers/armed")) return jsonResponse(armed);
      if (u.includes("/polling/disarm") && init?.method === "POST") {
        disarmCalls.push(u);
        armed = {
          ...armed,
          polling: armed.polling.filter((p) => !u.includes(`/workflows/${p.workflowId}/`)),
        };
        return jsonResponse({
          supported: true,
          armed: false,
          state: "off",
          intervalSeconds: 300,
          armedRevision: null,
          armedAt: null,
          nextDueAt: null,
          lastTickAt: null,
          lastOutcome: null,
          lastRunId: null,
          consecutiveFailures: 0,
          lastError: null,
          refreshError: null,
          issues: [],
        });
      }
      return jsonResponse({});
    }) as unknown as typeof fetch;

    mountHome();

    const list = await screen.findByTestId("armed-triggers-list");
    expect(list).toHaveTextContent("PR Agent Watcher");
    expect(list).toHaveTextContent("Agent poll");
    expect(list).toHaveTextContent("Every 5 minutes");
    expect(list).toHaveTextContent("CI Status Poller");
    expect(list).toHaveTextContent("Shell poll");
    expect(list).toHaveTextContent("Every 30 seconds");
    expect(list).toHaveTextContent("gh api rate limit exceeded");
    expect(list).toHaveTextContent("GitHub Issue Triage");
    expect(list).toHaveTextContent("Webhook");
    expect(list).toHaveTextContent("No deliveries yet");

    const prRow = screen.getByTestId("armed-trigger-polling-pr-agent");
    const disarmBtn = prRow.querySelector("button");
    expect(disarmBtn).not.toBeNull();
    fireEvent.click(disarmBtn as HTMLButtonElement);

    await waitFor(() => {
      expect(disarmCalls.length).toBe(1);
      expect(screen.queryByTestId("armed-trigger-polling-pr-agent")).not.toBeInTheDocument();
    });
  });

  it("shows an empty state when no triggers are armed", async () => {
    globalThis.fetch = vi.fn(async (url: string) => {
      const u = String(url);
      if (u.includes("/api/bootstrap")) return jsonResponse(BOOTSTRAP);
      if (u.includes("/api/runs")) return jsonResponse({ items: [], nextCursor: null });
      if (u.includes("/api/approvals")) return jsonResponse({ items: [], nextCursor: null });
      if (u.includes("/api/triggers/armed")) return jsonResponse({ polling: [], webhooks: [] });
      return jsonResponse({});
    }) as unknown as typeof fetch;

    mountHome();

    await waitFor(() => {
      expect(screen.getByTestId("armed-triggers-empty")).toBeInTheDocument();
    });
    expect(screen.getByTestId("armed-triggers-empty")).toHaveTextContent(
      "No armed polling or webhook triggers.",
    );
  });
});
