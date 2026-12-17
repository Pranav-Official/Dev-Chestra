import type {
  BootstrapResponse,
  PollTriggerStatus,
  ProjectView,
  ProjectWorkflowSourceView,
  RunSummary,
  WebhookTriggerStatus,
  WorkflowDocumentResponse,
  WorkflowListItem,
} from "@devchestra/api";
import type { RunId } from "@devchestra/core";
import type { ValidationReport, WorkflowFile } from "@devchestra/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createMemoryRouter, MemoryRouter, Route, RouterProvider, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../src/api/client.js";
import { workflowApi } from "../src/editor/api/workflowApi.js";
import { WorkflowEditor } from "../src/editor/page/WorkflowEditor.js";
import { ProjectRunsPage } from "../src/pages/ProjectRunsPage.js";
import { WorkflowsPage } from "../src/pages/WorkflowsPage.js";

const PROJECT: ProjectView = {
  id: "p1",
  name: "Demo project",
  path: "/tmp/demo",
  kind: "git",
  missing: false,
  addedAt: 1,
};

const FILE: WorkflowFile = {
  schemaVersion: 1,
  id: "demo",
  name: "Demo",
  graph: {
    nodes: [
      { id: "start", type: "start", name: "Start", params: [] },
      { id: "end", type: "end", name: "End", status: "success", result: "{}" },
    ],
    edges: [{ id: "e1", from: "start", to: "end" }],
  },
};

const REPORT: ValidationReport = {
  ok: true,
  errors: [],
  warnings: [],
  requires: {
    clis: [],
    tiers: [],
    networkNodes: [],
    shellCommands: [],
    projectWriteNodes: [],
    worktreeNodes: [],
    providers: [],
    envVars: [],
    irreversibleApprovals: [],
    budget: {},
  },
};

const BUILTIN: ProjectWorkflowSourceView = {
  bindingId: "wfsb_builtin",
  projectId: "p1",
  sourceId: null,
  kind: "builtin",
  alias: null,
  enabled: true,
  editMode: "editable",
  isDefault: false,
  layoutRevision: 1,
  createdAt: 1,
  updatedAt: 1,
};

const TEAM: ProjectWorkflowSourceView = {
  bindingId: "wfsb_team",
  projectId: "p1",
  sourceId: "wfs_team",
  kind: "local-checkout",
  alias: "team",
  enabled: true,
  editMode: "read-only",
  isDefault: true,
  layoutRevision: 1,
  createdAt: 1,
  updatedAt: 1,
};

const BOOTSTRAP: BootstrapResponse = {
  version: "0.1.0",
  instanceId: "test",
  projects: [PROJECT],
  counts: { runs: 0, activeRuns: 0, inbox: 0 },
  providers: [],
  clis: [],
  settings: { server: { port: 4821 }, defaults: { agentTimeoutMin: 10, shellTimeoutMin: 5 } },
};

const WEBHOOK_OFF: WebhookTriggerStatus = {
  supported: false,
  sourceBindingId: "wfsb_team",
  armed: false,
  state: "off",
  hookId: null,
  url: null,
  armedRevision: null,
  armedAt: null,
  lastDeliveryAt: null,
  refreshError: null,
  issues: [],
};

const POLL_OFF: PollTriggerStatus = {
  supported: false,
  sourceBindingId: "wfsb_team",
  armed: false,
  state: "off",
  intervalSeconds: null,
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
};

function externalDocument(readOnly = true): WorkflowDocumentResponse {
  return {
    workflow: FILE,
    text: JSON.stringify(FILE),
    etag: '"team-etag"',
    relativeFile: "workflows/demo.json",
    validation: REPORT,
    sourceBindingId: "wfsb_team",
    workflowSourceId: "wfs_team",
    sourceAlias: "team",
    sourceKind: "local-checkout",
    editMode: readOnly ? "read-only" : "editable",
  };
}

function renderEditor(document = externalDocument()) {
  vi.spyOn(api, "getWebhookTrigger").mockResolvedValue(WEBHOOK_OFF);
  vi.spyOn(api, "getPollTrigger").mockResolvedValue(POLL_OFF);
  vi.spyOn(api, "listProjectWorkflowSources").mockResolvedValue({
    items: [BUILTIN, { ...TEAM, editMode: document.editMode ?? "read-only" }],
    nextCursor: null,
  });
  vi.spyOn(api, "listProjectWorkspaces").mockResolvedValue({
    projectRoot: "/tmp/demo",
    git: true,
    worktrees: [],
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const router = createMemoryRouter(
    [
      {
        path: "/p/:pid/w/:wid",
        element: (
          <WorkflowEditor
            project={PROJECT}
            workflowId="demo"
            sourceBindingId="wfsb_team"
            document={document}
            onReloaded={() => undefined}
          />
        ),
      },
      { path: "/p/:pid/r/:rid", element: <div>run page</div> },
      { path: "/p/:pid/workflows", element: <div>workflow list</div> },
    ],
    { initialEntries: ["/p/p1/w/demo?sourceBindingId=wfsb_team"] },
  );
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

function renderWorkflows() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const router = createMemoryRouter(
    [
      { path: "/p/:pid/workflows", element: <WorkflowsPage /> },
      { path: "/p/:pid/w/:wid", element: <div data-testid="editor-target" /> },
    ],
    { initialEntries: ["/p/p1/workflows"] },
  );
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

afterEach(() => vi.restoreAllMocks());

describe("source-aware editor", () => {
  it("shows the save destination, blocks saves for read-only sources, and runs with source provenance", async () => {
    const save = vi.spyOn(workflowApi, "save");
    const validate = vi.spyOn(workflowApi, "validate").mockResolvedValue(REPORT);
    const start = vi
      .spyOn(workflowApi, "start")
      .mockResolvedValue({ runId: "run-1" as RunId, duplicate: false, status: "queued" });
    renderEditor();

    const destination = await screen.findByTestId("editor-save-destination");
    expect(destination).toHaveTextContent("team");
    expect(destination).toHaveTextContent("workflows/demo.json");
    expect(destination).toHaveTextContent("Read-only");
    expect(await screen.findByTestId("readonly-source-banner")).toHaveTextContent(
      /source is read-only/,
    );
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(save).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    const dialog = await screen.findByTestId("run-dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Review and run" }));
    const sourceReview = await screen.findByTestId("run-source-review");
    expect(sourceReview).toHaveTextContent("team");
    expect(sourceReview).toHaveTextContent("workflows/demo.json");
    expect(sourceReview).toHaveTextContent('"team-etag"');
    fireEvent.click(within(dialog).getByRole("button", { name: "Start run" }));
    await waitFor(() =>
      expect(validate).toHaveBeenCalledWith("p1", "demo", FILE, {
        sourceBindingId: "wfsb_team",
      }),
    );
    await waitFor(() =>
      expect(start).toHaveBeenCalledWith(
        "p1",
        "demo",
        { params: {}, etag: '"team-etag"', workspace: { mode: "project" } },
        expect.objectContaining({
          idempotencyKey: expect.any(String),
          sourceBindingId: "wfsb_team",
        }),
      ),
    );
  });

  it("autosaves edits back to an editable external checkout with its binding selector", async () => {
    const save = vi.spyOn(workflowApi, "save").mockResolvedValue(externalDocument(false));
    renderEditor(externalDocument(false));

    expect(await screen.findByTestId("editor-save-destination")).toHaveTextContent("Editable");
    expect(screen.queryByTestId("readonly-source-banner")).toBeNull();
    fireEvent.change(screen.getByRole("textbox", { name: "Workflow name" }), {
      target: { value: "Renamed external" },
    });
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1), { timeout: 3_000 });
    expect(save.mock.calls[0]?.[2]).toMatchObject({
      sourceBindingId: "wfsb_team",
      workflow: { name: "Renamed external" },
    });
  });
});

describe("source-aware workflow library", () => {
  it("labels sources, isolates read-only actions, and keeps source in editor links", async () => {
    vi.spyOn(api, "bootstrap").mockResolvedValue(BOOTSTRAP);
    vi.spyOn(api, "getWorkflowGroups").mockResolvedValue({
      document: { version: 1, groups: [], memberships: {} },
      etag: "a".repeat(64),
    });
    vi.spyOn(api, "listProjectWorkflowSources").mockResolvedValue({
      items: [BUILTIN, TEAM],
      nextCursor: null,
    });
    const builtinItem: WorkflowListItem = {
      id: "demo",
      name: "Built-in Demo",
      description: null,
      relativeFile: ".devchestra/workflows/demo.json",
      etag: '"b1"',
      updatedAt: 1,
      sourceBindingId: null,
      workflowSourceId: null,
      sourceAlias: null,
      sourceKind: "builtin",
      editMode: "editable",
      validationSummary: { ok: true, errors: 0, warnings: 0 },
    };
    const externalItem: WorkflowListItem = {
      id: "demo",
      name: "Team Demo",
      description: null,
      relativeFile: "workflows/demo.json",
      etag: '"e1"',
      updatedAt: 2,
      sourceBindingId: "wfsb_team",
      workflowSourceId: "wfs_team",
      sourceAlias: "team",
      sourceKind: "local-checkout",
      editMode: "read-only",
      validationSummary: { ok: true, errors: 0, warnings: 0 },
    };
    vi.spyOn(workflowApi, "list").mockImplementation(async (_project, _query, options) =>
      options?.sourceBindingId === "wfsb_team"
        ? { items: [externalItem], nextCursor: null }
        : { items: [builtinItem], nextCursor: null },
    );
    renderWorkflows();

    expect(await screen.findByText("Built-in Demo")).toBeInTheDocument();
    expect(screen.getByText("Team Demo")).toBeInTheDocument();
    expect(screen.getByTestId("workflow-row-wfsb_team:demo")).toBeInTheDocument();
    expect(screen.getAllByTestId("workflow-source-label").map((node) => node.textContent)).toEqual(
      expect.arrayContaining(["Project", "team"]),
    );
    expect(screen.getByRole("link", { name: "Team Demo" })).toHaveAttribute(
      "href",
      "/p/p1/w/demo?sourceBindingId=wfsb_team",
    );
    expect(screen.getByRole("link", { name: "Built-in Demo" })).toHaveAttribute(
      "href",
      "/p/p1/w/demo",
    );

    const filter = screen.getByRole("combobox", { name: "Filter by workflow source" });
    fireEvent.change(filter, { target: { value: "wfsb_team" } });
    expect(screen.queryByText("Built-in Demo")).toBeNull();
    expect(screen.getByText("Team Demo")).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText("Actions for Team Demo"));
    expect(screen.getByRole("button", { name: "Delete workflow" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Duplicate workflow" })).toBeDisabled();
  });
});

describe("source-aware run history", () => {
  it("filters by source-qualified workflow and shows historical provenance", async () => {
    vi.spyOn(api, "bootstrap").mockResolvedValue(BOOTSTRAP);
    vi.spyOn(api, "listProjectWorkflowSources").mockResolvedValue({
      items: [BUILTIN, TEAM],
      nextCursor: null,
    });
    vi.spyOn(workflowApi, "list").mockImplementation(async (_project, _query, options) =>
      options?.sourceBindingId === "wfsb_team"
        ? {
            items: [
              {
                id: "demo",
                name: "Team Demo",
                description: null,
                relativeFile: "workflows/demo.json",
                etag: '"e1"',
                updatedAt: 2,
                sourceBindingId: "wfsb_team",
                workflowSourceId: "wfs_team",
                sourceAlias: "team",
                sourceKind: "local-checkout",
                editMode: "read-only",
              },
            ],
            nextCursor: null,
          }
        : {
            items: [
              {
                id: "demo",
                name: "Built-in Demo",
                description: null,
                relativeFile: ".devchestra/workflows/demo.json",
                etag: '"b1"',
                updatedAt: 1,
                sourceBindingId: null,
                workflowSourceId: null,
                sourceAlias: null,
                sourceKind: "builtin",
                editMode: "editable",
              },
            ],
            nextCursor: null,
          },
    );
    const run: RunSummary = {
      id: "01ARZ3NDEKTSV4RRFFQ69G5FAV" as RunId,
      projectId: "p1",
      projectName: "Demo project",
      workflowId: "demo",
      workflowName: "Team Demo",
      sourceBindingId: "wfsb_team",
      workflowSourceId: "wfs_team",
      workflowRelativePath: "workflows/demo.json",
      sourceAlias: "team",
      sourceBundleDigest: "a".repeat(64),
      sourceSnapshotId: "b".repeat(64),
      runNumber: 3,
      kind: "run",
      status: "succeeded",
      createdAt: 1,
      startedAt: 1,
      endedAt: 2,
      pauseReason: null,
      costUsd: 0,
      tokens: 0,
      activeMs: 1,
    };
    const listRuns = vi
      .spyOn(api, "listRuns")
      .mockResolvedValue({ items: [run], nextCursor: null });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/p/p1/runs?workflow=demo&sourceBindingId=wfsb_team"]}>
          <Routes>
            <Route path="/p/:pid/runs" element={<ProjectRunsPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("Team Demo")).toBeInTheDocument();
    expect(screen.getByTestId("run-source-label")).toHaveTextContent("team");
    expect(listRuns).toHaveBeenCalledWith(
      expect.objectContaining({
        project: "p1",
        workflow: "demo",
        sourceBindingId: "wfsb_team",
      }),
      expect.anything(),
    );
    const filter = screen.getByRole("combobox", { name: "Filter by workflow" });
    expect(
      await within(filter).findByRole("option", { name: "team:Team Demo" }),
    ).toBeInTheDocument();
    expect(within(filter).getByRole("option", { name: "Built-in Demo" })).toBeInTheDocument();
  });
});
