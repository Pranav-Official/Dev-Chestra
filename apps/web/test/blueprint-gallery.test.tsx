import type {
  BootstrapResponse,
  ProjectView,
  WorkflowDocumentResponse,
  WorkflowListItem,
} from "@devchestra/api";
import type { ValidationReport, WorkflowFile } from "@devchestra/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../src/api/client.js";
import { workflowApi } from "../src/editor/api/workflowApi.js";
import { WorkflowsPage } from "../src/pages/WorkflowsPage.js";

const PROJECT: ProjectView = {
  id: "p1",
  name: "Studio Project",
  path: "/tmp/studio",
  kind: "git",
  missing: false,
  addedAt: 1,
};

const REPORT: ValidationReport = {
  ok: true,
  errors: [],
  warnings: [],
  requires: {
    clis: [],
    tiers: ["medium"],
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

const VALID_WORKFLOW: WorkflowFile = {
  schemaVersion: 1,
  id: "imported-flow",
  name: "Imported Flow",
  graph: {
    nodes: [
      { id: "start", type: "start", name: "Start", params: [], ui: { x: 64, y: 160 } },
      {
        id: "end",
        type: "end",
        name: "Done",
        status: "success",
        result: "{}",
        ui: { x: 320, y: 160 },
      },
    ],
    edges: [{ id: "e1", from: "start", to: "end" }],
  },
};

const LIST_ITEM: WorkflowListItem = {
  id: "pr-review",
  name: "PR Review",
  description: "Risk-based PR review",
  relativeFile: ".devchestra/workflows/pr-review.json",
  etag: "etag-1",
  updatedAt: 1_700_000_000_000,
  validationSummary: { ok: true, errors: 0, warnings: 0 },
};

function docFor(workflow: WorkflowFile): WorkflowDocumentResponse {
  return {
    workflow,
    text: `${JSON.stringify(workflow, null, 2)}\n`,
    etag: "etag-new",
    relativeFile: `.devchestra/workflows/${workflow.id}.json`,
    validation: REPORT,
  };
}

function makeBootstrap(): BootstrapResponse {
  return {
    version: "0.1.0",
    instanceId: "test",
    projects: [PROJECT],
    counts: { runs: 0, activeRuns: 0, inbox: 0 },
    providers: [],
    clis: [],
    settings: {} as BootstrapResponse["settings"],
  };
}

function renderWorkflows(items: WorkflowListItem[] = [LIST_ITEM]) {
  vi.spyOn(api, "bootstrap").mockResolvedValue(makeBootstrap());
  vi.spyOn(workflowApi, "list").mockResolvedValue({ items, nextCursor: null });
  vi.spyOn(api, "getWorkflowGroups").mockResolvedValue({
    document: { version: 1, groups: [], memberships: {} },
    etag: "g".repeat(64),
  });

  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const router = createMemoryRouter(
    [
      { path: "/p/:pid/workflows", element: <WorkflowsPage /> },
      { path: "/p/:pid/w/:wid", element: <div data-testid="editor-opened" /> },
    ],
    { initialEntries: ["/p/p1/workflows"] },
  );
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { router, queryClient };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Blueprint Gallery & Import/Export/Duplicate", () => {
  it("filters curated blueprints by category, renders SVG previews, and creates from a selected blueprint", async () => {
    const createSpy = vi
      .spyOn(workflowApi, "create")
      .mockResolvedValue(docFor({ ...VALID_WORKFLOW, id: "my-pr-router", name: "My PR Router" }));

    renderWorkflows([]);
    expect(await screen.findByText("No workflows yet")).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole("button", { name: "New workflow" })[0] as HTMLElement);

    // All 6 curated cards render with inline SVG previews
    const prCard = await screen.findByTestId("blueprint-card-pr-review-router");
    expect(prCard.querySelector("svg.bp-svg")).not.toBeNull();
    expect(screen.getByTestId("blueprint-card-parallel-audit")).toBeInTheDocument();
    expect(screen.getByTestId("blueprint-card-test-fix-loop")).toBeInTheDocument();
    expect(screen.getByTestId("blueprint-card-batch-triage")).toBeInTheDocument();

    // Filter to Code Review category
    fireEvent.click(screen.getByTestId("bp-cat-code-review"));
    expect(screen.getByTestId("blueprint-card-pr-review-router")).toBeInTheDocument();
    expect(screen.getByTestId("blueprint-card-parallel-audit")).toBeInTheDocument();
    expect(screen.queryByTestId("blueprint-card-batch-triage")).toBeNull();

    // Select PR Review & Risk Router and submit
    fireEvent.click(screen.getByTestId("blueprint-card-pr-review-router"));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "My PR Router" } });
    fireEvent.click(screen.getByRole("button", { name: "Create workflow" }));

    expect(await screen.findByTestId("editor-opened")).toBeInTheDocument();
    expect(createSpy).toHaveBeenCalledWith("p1", {
      name: "My PR Router",
      template: "pr-review-router",
    });
  });

  it("validates imported workflow JSON live and creates the workflow with chosen name/id", async () => {
    const createSpy = vi
      .spyOn(workflowApi, "create")
      .mockResolvedValue(docFor({ ...VALID_WORKFLOW, id: "custom-import", name: "Custom Import" }));

    renderWorkflows();
    fireEvent.click(await screen.findByTestId("import-workflow-btn"));

    const textarea = await screen.findByTestId("import-json-textarea");
    const submitBtn = screen.getByRole("button", { name: "Import workflow" });
    expect(submitBtn).toBeDisabled();

    // Invalid JSON shows live error
    fireEvent.change(textarea, { target: { value: "{ bad json" } });
    expect(await screen.findByTestId("import-validation-error")).toHaveTextContent(/Invalid JSON/i);
    expect(submitBtn).toBeDisabled();

    // Valid workflow JSON validates cleanly and auto-populates Name & ID
    fireEvent.change(textarea, { target: { value: JSON.stringify(VALID_WORKFLOW, null, 2) } });
    expect(await screen.findByTestId("import-validation-ok")).toHaveTextContent(
      /Valid workflow · 2 nodes, 1 edges/i,
    );
    expect(screen.getByLabelText("Name")).toHaveValue("Imported Flow");
    expect(screen.getByLabelText("Workflow id (optional)")).toHaveValue("imported-flow");

    // Override Name & ID and import
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Custom Import" } });
    fireEvent.change(screen.getByLabelText("Workflow id (optional)"), {
      target: { value: "custom-import" },
    });
    fireEvent.click(submitBtn);

    expect(await screen.findByTestId("editor-opened")).toBeInTheDocument();
    expect(createSpy).toHaveBeenCalledWith("p1", {
      name: "Custom Import",
      id: "custom-import",
      workflow: {
        ...VALID_WORKFLOW,
        id: "custom-import",
        name: "Custom Import",
      },
    });
  });

  it("duplicates and exports a workflow from the WorkflowsPage row actions menu", async () => {
    const sourceDoc = docFor({ ...VALID_WORKFLOW, id: "pr-review", name: "PR Review" });
    vi.spyOn(workflowApi, "get").mockResolvedValue(sourceDoc);
    const createSpy = vi
      .spyOn(workflowApi, "create")
      .mockResolvedValue(
        docFor({ ...VALID_WORKFLOW, id: "pr-review-copy", name: "PR Review (Copy)" }),
      );

    const createObjectURL = vi.fn(() => "blob:mock-url");
    const revokeObjectURL = vi.fn();
    const originalCreateObjectURL = URL.createObjectURL;
    const originalRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = createObjectURL;
    URL.revokeObjectURL = revokeObjectURL;
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    try {
      renderWorkflows();
      expect(await screen.findByTestId("workflow-row-pr-review")).toBeInTheDocument();

      // Duplicate
      fireEvent.click(screen.getByLabelText("Actions for PR Review"));
      fireEvent.click(screen.getByRole("button", { name: "Duplicate workflow" }));

      await waitFor(() =>
        expect(createSpy).toHaveBeenCalledWith("p1", {
          id: "pr-review-copy",
          name: "PR Review (Copy)",
          workflow: {
            ...sourceDoc.workflow,
            id: "pr-review-copy",
            name: "PR Review (Copy)",
          },
        }),
      );
      expect(await screen.findByTestId("workflow-action-notice")).toHaveTextContent(
        /Duplicated "PR Review"/i,
      );

      // Export JSON
      fireEvent.click(screen.getByLabelText("Actions for PR Review"));
      fireEvent.click(screen.getByRole("button", { name: "Export JSON" }));

      await waitFor(() => expect(createObjectURL).toHaveBeenCalledTimes(1));
      expect(clickSpy).toHaveBeenCalledTimes(1);
      expect(await screen.findByTestId("workflow-action-notice")).toHaveTextContent(
        /Exported pr-review\.json/i,
      );
    } finally {
      URL.createObjectURL = originalCreateObjectURL;
      URL.revokeObjectURL = originalRevokeObjectURL;
    }
  });
});
