import { emptyRunView, type RunView } from "@devchestra/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactElement } from "react";
import { describe, expect, it, vi } from "vitest";
import type { RunChangesResponse } from "../src/api/types.js";
import { parseTab } from "../src/pages/RunPage.js";
import { ApprovalPanel } from "../src/run/ApprovalPanel.js";
import { ChangesPanel } from "../src/run/ChangesPanel.js";

function withQuery(ui: ReactElement) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return <QueryClientProvider client={client}>{ui}</QueryClientProvider>;
}

function sampleChanges(): RunChangesResponse {
  return {
    available: true,
    workspacePath: "/tmp/demo-repo",
    branch: "feat/fix-tests",
    baseCommit: "abcdef1234567890abcdef1234567890abcdef12",
    headCommit: "1234567890abcdef1234567890abcdef12345678",
    stats: {
      filesChanged: 4,
      insertions: 14,
      deletions: 2,
      truncatedFiles: 0,
    },
    files: [
      {
        path: "src/math.ts",
        status: "modified",
        insertions: 2,
        deletions: 1,
        binary: false,
        truncated: false,
        hunks: [
          {
            header: "@@ -1,3 +1,4 @@ export function sum(values: number[]) {",
            oldStart: 1,
            oldLines: 3,
            newStart: 1,
            newLines: 4,
            lines: [
              {
                kind: "context",
                oldLine: 1,
                newLine: 1,
                text: "export function sum(values: number[]) {",
              },
              { kind: "del", oldLine: 2, newLine: null, text: "  return 0;" },
              {
                kind: "add",
                oldLine: null,
                newLine: 2,
                text: "  return values.reduce((a, b) => a + b, 0);",
              },
              { kind: "context", oldLine: 3, newLine: 3, text: "}" },
            ],
          },
        ],
      },
      {
        path: "test/math.test.ts",
        status: "untracked",
        insertions: 12,
        deletions: 0,
        binary: false,
        truncated: true,
        hunks: [
          {
            header: "@@ -0,0 +1,2 @@",
            oldStart: 0,
            oldLines: 0,
            newStart: 1,
            newLines: 2,
            lines: [
              {
                kind: "add",
                oldLine: null,
                newLine: 1,
                text: "import { sum } from '../src/math.js';",
              },
              { kind: "add", oldLine: null, newLine: 2, text: "expect(sum([1, 2])).toBe(3);" },
            ],
          },
        ],
      },
      {
        path: "src/legacy.ts",
        status: "deleted",
        insertions: 0,
        deletions: 1,
        binary: false,
        truncated: false,
        hunks: [
          {
            header: "@@ -1,1 +0,0 @@",
            oldStart: 1,
            oldLines: 1,
            newStart: 0,
            newLines: 0,
            lines: [
              { kind: "del", oldLine: 1, newLine: null, text: "export const unused = true;" },
            ],
          },
        ],
      },
      {
        path: "assets/diagram.png",
        status: "added",
        insertions: 0,
        deletions: 0,
        binary: true,
        truncated: false,
        hunks: [],
      },
    ],
  };
}

describe("parseTab", () => {
  it("recognizes changes alongside detail, events, and transcript", () => {
    expect(parseTab("changes")).toBe("changes");
    expect(parseTab("events")).toBe("events");
    expect(parseTab("transcript")).toBe("transcript");
    expect(parseTab("unknown")).toBe("detail");
    expect(parseTab(null)).toBe("detail");
  });
});

describe("ChangesPanel", () => {
  it("renders summary stats, file list, unified diff hunks, binary and truncated notices", () => {
    const onRefresh = vi.fn();
    render(
      <ChangesPanel
        data={sampleChanges()}
        isPending={false}
        isFetching={false}
        error={null}
        onRefresh={onRefresh}
      />,
    );

    expect(screen.getByTestId("changes-summary")).toHaveTextContent("feat/fix-tests");
    expect(screen.getByTestId("changes-summary")).toHaveTextContent("base abcdef1");
    expect(screen.getByTestId("changes-totals")).toHaveTextContent("4 files");
    expect(screen.getByTestId("changes-totals")).toHaveTextContent("+14");
    expect(screen.getByTestId("changes-totals")).toHaveTextContent("−2");

    expect(screen.getByTestId("diff-file-src/math.ts")).toHaveTextContent(
      "return values.reduce((a, b) => a + b, 0);",
    );
    expect(screen.getByTestId("diff-truncated-test/math.test.ts")).toBeInTheDocument();
    expect(screen.getByTestId("diff-binary-assets/diagram.png")).toHaveTextContent(
      "Binary file changed",
    );
  });

  it("filters files by filename and supports expand/collapse all and refresh", async () => {
    const user = userEvent.setup();
    const onRefresh = vi.fn();
    render(
      <ChangesPanel
        data={sampleChanges()}
        isPending={false}
        isFetching={false}
        error={null}
        onRefresh={onRefresh}
      />,
    );

    await user.type(screen.getByTestId("changes-filter"), "math.test");
    expect(screen.getByTestId("diff-file-test/math.test.ts")).toBeInTheDocument();
    expect(screen.queryByTestId("diff-file-src/math.ts")).not.toBeInTheDocument();

    await user.clear(screen.getByTestId("changes-filter"));
    await user.type(screen.getByTestId("changes-filter"), "nonexistent-xyz");
    expect(screen.getByTestId("changes-filter-empty")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Clear filter" }));
    expect(screen.getByTestId("diff-file-src/math.ts")).toBeInTheDocument();

    await user.click(screen.getByTestId("changes-toggle-all"));
    expect(screen.queryByTestId("diff-binary-assets/diagram.png")).not.toBeInTheDocument();

    await user.click(screen.getByTestId("changes-list-item-assets/diagram.png"));
    expect(screen.getByTestId("diff-binary-assets/diagram.png")).toBeInTheDocument();

    await user.click(screen.getByTestId("changes-refresh"));
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it("renders clean and unavailable states clearly", () => {
    const { rerender } = render(
      <ChangesPanel
        data={{
          available: true,
          branch: "main",
          baseCommit: null,
          headCommit: "a".repeat(40),
          stats: { filesChanged: 0, insertions: 0, deletions: 0, truncatedFiles: 0 },
          files: [],
        }}
        isPending={false}
        isFetching={false}
        error={null}
        onRefresh={() => undefined}
      />,
    );
    expect(screen.getByTestId("changes-clean")).toHaveTextContent("Working tree is clean");

    rerender(
      <ChangesPanel
        data={{
          available: false,
          reason: "Workspace is not a Git repository.",
          branch: null,
          baseCommit: null,
          headCommit: null,
          stats: { filesChanged: 0, insertions: 0, deletions: 0, truncatedFiles: 0 },
          files: [],
        }}
        isPending={false}
        isFetching={false}
        error={null}
        onRefresh={() => undefined}
      />,
    );
    expect(screen.getByTestId("changes-unavailable")).toHaveTextContent(
      "Workspace is not a Git repository.",
    );
  });
});

describe("ApprovalPanel workspace changes callout", () => {
  const snapshot = {
    name: "Fix failing tests",
    graph: {
      nodes: [{ id: "approval", type: "approval", name: "Keep these changes?" }],
      edges: [],
    },
  } as unknown as Parameters<typeof ApprovalPanel>[0]["snapshot"];

  function waitingApprovalView(): RunView {
    const view = emptyRunView();
    view.status = "waiting_approval";
    view.lastEventId = 10;
    view.executions.approval = {
      path: "approval",
      nodeId: "approval",
      status: "waiting_approval",
      attempt: 1,
      generation: 1,
      kind: "approval",
      approvalRequest: {
        requestId: "req-1",
        message: "Keep these changes?",
        irreversible: false,
        criteria: ["Tests pass"],
        attempt: 1,
        generation: 1,
        eventId: 10,
      },
      approvalDecision: null,
    } as never;
    return view;
  }

  it("renders the inline review callout and jumps to Changes tab on click", async () => {
    const user = userEvent.setup();
    const onOpenChanges = vi.fn();
    render(
      withQuery(
        <ApprovalPanel
          runId="r1"
          path="approval"
          snapshot={snapshot}
          view={waitingApprovalView()}
          isReplay={false}
          changes={sampleChanges()}
          onOpenChanges={onOpenChanges}
        />,
      ),
    );

    const callout = screen.getByTestId("approval-changes-callout");
    expect(callout).toHaveTextContent("Review workspace changes");
    expect(callout).toHaveTextContent("4 files changed");
    expect(callout).toHaveTextContent("+14");
    expect(callout).toHaveTextContent("−2");

    await user.click(screen.getByTestId("approval-review-changes"));
    expect(onOpenChanges).toHaveBeenCalledTimes(1);
  });

  it("hides the callout when replaying or when no files changed", () => {
    const { rerender } = render(
      withQuery(
        <ApprovalPanel
          runId="r1"
          path="approval"
          snapshot={snapshot}
          view={waitingApprovalView()}
          isReplay={true}
          changes={sampleChanges()}
          onOpenChanges={() => undefined}
        />,
      ),
    );
    expect(screen.queryByTestId("approval-changes-callout")).not.toBeInTheDocument();

    rerender(
      withQuery(
        <ApprovalPanel
          runId="r1"
          path="approval"
          snapshot={snapshot}
          view={waitingApprovalView()}
          isReplay={false}
          changes={{
            available: true,
            stats: { filesChanged: 0, insertions: 0, deletions: 0, truncatedFiles: 0 },
            files: [],
          }}
          onOpenChanges={() => undefined}
        />,
      ),
    );
    expect(screen.queryByTestId("approval-changes-callout")).not.toBeInTheDocument();
  });
});
