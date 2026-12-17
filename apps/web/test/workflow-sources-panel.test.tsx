import type {
  BootstrapResponse,
  ProjectWorkflowSourceView,
  WorkflowSourceView,
} from "@devchestra/api";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../src/api/client.js";
import { WorkflowSourcesPanel } from "../src/pages/settings/WorkflowSourcesPanel.js";

const PROJECT = {
  id: "p1",
  name: "Demo project",
  path: "/tmp/demo",
  kind: "git" as const,
  missing: false,
  addedAt: 1,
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

const BINDING: ProjectWorkflowSourceView = {
  bindingId: "wfsb_team",
  projectId: "p1",
  sourceId: "wfs_team",
  kind: "local-checkout",
  alias: "team",
  enabled: true,
  editMode: "editable",
  isDefault: true,
  layoutRevision: 2,
  createdAt: 2,
  updatedAt: 2,
};

const SOURCE: WorkflowSourceView = {
  id: "wfs_team",
  kind: "local-checkout",
  name: "team-automation",
  canonicalRoot: "/work/team-automation",
  missing: false,
  health: "ok",
  manifest: { version: 1, workflowsDir: "workflows", bundlePaths: ["workflows", "scripts"] },
  workflowsDir: "workflows",
  createdAt: 2,
  updatedAt: 2,
};

function renderPanel(path = "/p/p1/settings/sources") {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/p/:pid/settings/sources" element={<WorkflowSourcesPanel />} />
          <Route path="/settings/sources" element={<WorkflowSourcesPanel />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function mockBase() {
  vi.spyOn(api, "bootstrap").mockResolvedValue(BOOTSTRAP);
  vi.spyOn(api, "listProjectWorkflowSources").mockResolvedValue({
    items: [BUILTIN, BINDING],
    nextCursor: null,
  });
  vi.spyOn(api, "listWorkflowSources").mockResolvedValue({
    items: [SOURCE],
    nextCursor: null,
  });
}

afterEach(() => vi.restoreAllMocks());

describe("WorkflowSourcesPanel", () => {
  it("asks for a project when opened globally", async () => {
    renderPanel("/settings/sources");
    expect(await screen.findByTestId("workflow-sources-no-project")).toBeInTheDocument();
  });

  it("lists attached sources with health, root, editability and default state", async () => {
    mockBase();
    renderPanel();
    const list = await screen.findByTestId("attached-workflow-sources");
    expect(within(list).getByText("team")).toBeInTheDocument();
    expect(within(list).getByText("/work/team-automation")).toBeInTheDocument();
    const row = within(list).getByTestId("source-binding-wfsb_team");
    expect(within(row).getByText("Healthy")).toBeInTheDocument();
    expect(within(row).getByText("Default destination")).toBeInTheDocument();
    expect(within(row).getByLabelText("Edit mode for team")).toHaveValue("editable");
    expect(within(row).getByRole("button", { name: /Detach/ })).toBeInTheDocument();
    expect(within(list).getByText("Project (built-in)")).toBeInTheDocument();
    expect(
      within(within(list).getByTestId("source-binding-wfsb_builtin")).queryByRole("button", {
        name: /Detach/,
      }),
    ).toBeNull();
  });

  it("updates alias, editability, enabled state and default binding", async () => {
    mockBase();
    vi.spyOn(api, "updateProjectWorkflowSource").mockImplementation(
      async (_pid, bindingId, body) => ({
        ...BINDING,
        bindingId,
        ...body,
      }),
    );
    renderPanel();
    const row = await screen.findByTestId("source-binding-wfsb_team");
    fireEvent.change(within(row).getByLabelText("Alias for team"), {
      target: { value: "automation" },
    });
    fireEvent.click(within(row).getByRole("button", { name: "Save alias" }));
    await waitFor(() =>
      expect(api.updateProjectWorkflowSource).toHaveBeenCalledWith("p1", "wfsb_team", {
        alias: "automation",
      }),
    );

    fireEvent.change(within(row).getByLabelText("Edit mode for team"), {
      target: { value: "read-only" },
    });
    await waitFor(() =>
      expect(api.updateProjectWorkflowSource).toHaveBeenCalledWith("p1", "wfsb_team", {
        editMode: "read-only",
      }),
    );

    fireEvent.click(within(row).getByLabelText("Enabled for team"));
    await waitFor(() =>
      expect(api.updateProjectWorkflowSource).toHaveBeenCalledWith("p1", "wfsb_team", {
        enabled: false,
      }),
    );
  });

  it("relinks a moved source and detaches a binding after confirmation", async () => {
    mockBase();
    const relink = vi
      .spyOn(api, "relinkWorkflowSource")
      .mockResolvedValue({ ...SOURCE, canonicalRoot: "/work/moved" });
    const detach = vi.spyOn(api, "detachWorkflowSource").mockResolvedValue(undefined);
    renderPanel();
    const row = await screen.findByTestId("source-binding-wfsb_team");
    fireEvent.click(within(row).getByRole("button", { name: /Relink/ }));
    const dialog = await screen.findByTestId("source-relink-dialog");
    fireEvent.change(within(dialog).getByLabelText("Source checkout path"), {
      target: { value: "/work/moved" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Relink source" }));
    await waitFor(() => expect(relink).toHaveBeenCalledWith("wfs_team", { path: "/work/moved" }));

    fireEvent.click(within(row).getByRole("button", { name: /Detach/ }));
    const confirm = await screen.findByRole("dialog", { name: "Detach workflow source" });
    expect(confirm).toHaveTextContent(/Armed webhook and polling triggers .* are disarmed/);
    fireEvent.click(within(confirm).getByRole("button", { name: "Detach" }));
    await waitFor(() => expect(detach).toHaveBeenCalledWith("p1", "wfsb_team"));
  });

  it("attaches an existing source and registers+attaches a folder source", async () => {
    mockBase();
    const attach = vi
      .spyOn(api, "attachWorkflowSource")
      .mockResolvedValue({ ...BINDING, bindingId: "wfsb_new", alias: "automation" });
    const register = vi.spyOn(api, "registerWorkflowSource").mockResolvedValue(SOURCE);
    renderPanel();

    const existingHeading = await screen.findByRole("heading", {
      name: "Attach an existing source",
    });
    const existingCard = existingHeading.closest("section") as HTMLElement;
    await within(existingCard).findByRole("option", { name: /team-automation/ });
    fireEvent.change(within(existingCard).getByLabelText("Registered source"), {
      target: { value: "wfs_team" },
    });
    fireEvent.change(within(existingCard).getByLabelText("Project-local alias"), {
      target: { value: "automation" },
    });
    fireEvent.click(within(existingCard).getByRole("button", { name: "Attach source" }));
    await waitFor(() =>
      expect(attach).toHaveBeenCalledWith("p1", {
        sourceId: "wfs_team",
        alias: "automation",
        editMode: "editable",
        enabled: true,
      }),
    );

    const registerHeading = await screen.findByRole("heading", {
      name: "Register a folder source and attach it",
    });
    const registerCard = registerHeading.closest("section") as HTMLElement;
    fireEvent.change(within(registerCard).getByLabelText("Local checkout path"), {
      target: { value: "/work/team-automation" },
    });
    fireEvent.change(within(registerCard).getByLabelText("Project-local alias"), {
      target: { value: "automation" },
    });
    fireEvent.click(within(registerCard).getByRole("button", { name: "Register and attach" }));
    await waitFor(() => expect(register).toHaveBeenCalledWith({ path: "/work/team-automation" }));
    await waitFor(() =>
      expect(attach).toHaveBeenLastCalledWith("p1", {
        sourceId: "wfs_team",
        alias: "automation",
        editMode: "editable",
        enabled: true,
      }),
    );
  });

  it("shows a missing-checkout warning with recovery copy", async () => {
    vi.spyOn(api, "bootstrap").mockResolvedValue(BOOTSTRAP);
    vi.spyOn(api, "listProjectWorkflowSources").mockResolvedValue({
      items: [BUILTIN, BINDING],
      nextCursor: null,
    });
    vi.spyOn(api, "listWorkflowSources").mockResolvedValue({
      items: [{ ...SOURCE, missing: true, health: "missing" }],
      nextCursor: null,
    });
    renderPanel();
    const row = await screen.findByTestId("source-binding-wfsb_team");
    expect(within(row).getByText("Folder missing")).toBeInTheDocument();
    expect(within(row).getByText(/Relink it before editing or running/)).toBeInTheDocument();
    expect(within(row).getByRole("button", { name: /Relink/ })).toBeInTheDocument();
  });
});
