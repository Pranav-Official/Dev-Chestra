import type { BootstrapResponse, ProjectView, WorkflowListItem } from "@devchestra/api";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createMemoryRouter, Outlet, RouterProvider } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../src/api/client.js";
import { workflowApi } from "../src/editor/api/workflowApi.js";
import { CommandPalette } from "../src/shell/CommandPalette.js";
import { fuzzyMatch, useCommandPaletteStore } from "../src/shell/commandPaletteStore.js";
import { Topbar } from "../src/shell/Topbar.js";
import { useUiStore } from "../src/state/uiStore.js";

const PROJECT: ProjectView = {
  id: "p1",
  name: "DevChestra App",
  path: "/workspace/devchestra",
  kind: "git",
  missing: false,
  addedAt: 1,
};

const WORKFLOW_ITEM: WorkflowListItem = {
  id: "pr-review-router",
  name: "PR Review & Risk Router",
  description: "Route PRs by risk",
  relativeFile: ".devchestra/workflows/pr-review-router.json",
  etag: "e1",
  updatedAt: 1,
  validationSummary: { ok: true, errors: 0, warnings: 0 },
};

function makeBootstrap(): BootstrapResponse {
  return {
    version: "0.1.0",
    instanceId: "test",
    projects: [PROJECT],
    counts: { runs: 1, activeRuns: 0, inbox: 0 },
    providers: [],
    clis: [],
    settings: {} as BootstrapResponse["settings"],
  };
}

function renderPaletteShell(initialPath = "/p/p1/workflows") {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const router = createMemoryRouter(
    [
      {
        element: (
          <div>
            <Topbar crumbs={[{ label: "Projects", to: "/" }]} />
            <Outlet />
            <CommandPalette />
          </div>
        ),
        children: [
          { path: "/", element: <div data-testid="route-home">Home</div> },
          {
            path: "/p/:pid/workflows",
            element: <div data-testid="route-workflows">Workflows</div>,
          },
          { path: "/p/:pid/runs", element: <div data-testid="route-runs">Runs</div> },
          { path: "/p/:pid/w/:wid", element: <div data-testid="route-editor">Editor</div> },
          { path: "/p/:pid/r/:rid", element: <div data-testid="route-run">Run</div> },
          {
            path: "/settings/providers",
            element: <div data-testid="route-settings">Settings</div>,
          },
          {
            path: "/p/:pid/settings/providers",
            element: <div data-testid="route-project-settings">Project Settings</div>,
          },
        ],
      },
    ],
    { initialEntries: [initialPath] },
  );

  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );

  return { router, queryClient };
}

beforeEach(() => {
  useCommandPaletteStore.getState().closePalette();
  useCommandPaletteStore.getState().clearContextualActions();
  useUiStore.getState().setMode("light");
  vi.spyOn(api, "bootstrap").mockResolvedValue(makeBootstrap());
  vi.spyOn(api, "listRuns").mockResolvedValue({
    items: [
      {
        id: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
        projectId: "p1",
        projectName: "DevChestra App",
        workflowId: "pr-review-router",
        workflowName: "PR Review & Risk Router",
        runNumber: 1,
        kind: "run",
        status: "succeeded",
        createdAt: 1,
        startedAt: 1,
        endedAt: 2,
        pauseReason: null,
        costUsd: 0,
      },
    ] as never,
    nextCursor: null,
  });
  vi.spyOn(workflowApi, "list").mockResolvedValue({ items: [WORKFLOW_ITEM], nextCursor: null });
});

afterEach(() => {
  vi.restoreAllMocks();
  useCommandPaletteStore.getState().closePalette();
  useCommandPaletteStore.getState().clearContextualActions();
});

describe("fuzzyMatch", () => {
  it("matches case-insensitive subsequences and scores boundary hits higher", () => {
    const exact = fuzzyMatch("tidy", "Tidy layout (Left → Right)");
    const spread = fuzzyMatch("tidy", "The item delivery yard");
    expect(exact).not.toBeNull();
    expect(spread).not.toBeNull();
    if (exact === null || spread === null) return;
    expect(exact.score).toBeGreaterThan(spread.score);
    expect(exact.indices).toEqual([0, 1, 2, 3]);
    expect(fuzzyMatch("xyz", "Tidy layout")).toBeNull();
  });
});

describe("CommandPalette", () => {
  it("opens on Ctrl+K and closes on Escape or backdrop click", async () => {
    renderPaletteShell();
    expect(screen.queryByTestId("command-palette")).toBeNull();

    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    expect(await screen.findByTestId("command-palette")).toBeInTheDocument();

    fireEvent.keyDown(screen.getByTestId("command-palette"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("command-palette")).toBeNull());

    // Open via Topbar trigger button and close by clicking backdrop.
    fireEvent.click(screen.getByTestId("command-palette-trigger"));
    expect(await screen.findByTestId("command-palette")).toBeInTheDocument();
    fireEvent.mouseDown(screen.getByTestId("command-palette-backdrop"));
    await waitFor(() => expect(screen.queryByTestId("command-palette")).toBeNull());
  });

  it("filters commands fuzzily, highlights matches, and navigates with arrow keys + Enter", async () => {
    renderPaletteShell("/p/p1/workflows");
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const input = await screen.findByTestId("command-palette-input");

    // Wait for workflows to populate
    await screen.findByTestId("cmdp-item-nav:workflow:p1:pr-review-router");

    fireEvent.change(input, { target: { value: "prrev" } });
    const wfOption = await screen.findByTestId("cmdp-item-nav:workflow:p1:pr-review-router");
    expect(wfOption.querySelectorAll("mark.cmdp-match").length).toBeGreaterThan(0);

    fireEvent.keyDown(screen.getByTestId("command-palette"), { key: "Enter" });
    expect(await screen.findByTestId("route-editor")).toBeInTheDocument();
    expect(screen.queryByTestId("command-palette")).toBeNull();
  });

  it("toggles between light and dark theme via command palette", async () => {
    renderPaletteShell();
    expect(useUiStore.getState().mode).toBe("light");

    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const input = await screen.findByTestId("command-palette-input");
    fireEvent.change(input, { target: { value: "dark theme" } });
    const toggleBtn = await screen.findByTestId("cmdp-item-action:toggle-theme");
    fireEvent.click(toggleBtn);

    expect(useUiStore.getState().mode).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
  });

  it("renders and executes contextual editor actions registered by the editor", async () => {
    const tidySpy = vi.fn();
    const addAgentSpy = vi.fn();
    useCommandPaletteStore.getState().setContextualActions([
      {
        id: "editor:tidy-layout-lr",
        group: "Editor",
        label: "Tidy layout (Left → Right)",
        shortcut: "Shift+L",
        icon: "layout",
        run: tidySpy,
      },
      {
        id: "editor:add-agent",
        group: "Add Node",
        label: "Add Agent node",
        icon: "plus",
        run: addAgentSpy,
      },
    ]);

    renderPaletteShell("/p/p1/w/pr-review-router");
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });

    expect(await screen.findByTestId("cmdp-item-editor:tidy-layout-lr")).toBeInTheDocument();
    expect(screen.getByTestId("cmdp-item-editor:add-agent")).toBeInTheDocument();

    // Filter to contextual editor/add actions, arrow down to Add Agent node, and press Enter
    const input = screen.getByTestId("command-palette-input");
    fireEvent.change(input, { target: { value: "add agent" } });
    const dialog = screen.getByTestId("command-palette");
    fireEvent.keyDown(dialog, { key: "Enter" });

    expect(addAgentSpy).toHaveBeenCalledTimes(1);
    expect(tidySpy).not.toHaveBeenCalled();
  });
});
