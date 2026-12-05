import type { WorkflowTemplate } from "@devchestra/api";
import type { ModelTierId } from "@devchestra/schema";

export type BlueprintCategory = "Starter" | "Code Review" | "Quality" | "Batch";

export const BLUEPRINT_CATEGORIES: readonly ("All" | BlueprintCategory)[] = [
  "All",
  "Starter",
  "Code Review",
  "Quality",
  "Batch",
];

export type PreviewNodeKind =
  | "start"
  | "agent"
  | "shell"
  | "gate"
  | "join"
  | "approval"
  | "loop"
  | "foreach"
  | "end";

export interface BlueprintPreviewNode {
  id: string;
  x: number;
  y: number;
  kind: PreviewNodeKind;
  shortLabel: string;
}

export interface BlueprintPreviewEdge {
  from: string;
  to: string;
  dashed?: boolean;
}

export interface BlueprintDescriptor {
  id: Exclude<WorkflowTemplate, "linear-fake">;
  title: string;
  category: BlueprintCategory;
  description: string;
  nodeCount: number;
  tiers: readonly ModelTierId[];
  highlights: readonly string[];
  previewNodes: readonly BlueprintPreviewNode[];
  previewEdges: readonly BlueprintPreviewEdge[];
}

export const WORKFLOW_BLUEPRINTS: readonly BlueprintDescriptor[] = [
  {
    id: "blank",
    title: "Blank Canvas",
    category: "Starter",
    description: "Start from an empty canvas and compose your own graph node by node.",
    nodeCount: 0,
    tiers: [],
    highlights: ["Empty canvas"],
    previewNodes: [],
    previewEdges: [],
  },
  {
    id: "linear",
    title: "Linear Agent & Shell",
    category: "Starter",
    description:
      "Inspect the repository with a read-only agent, run a shell status check, and return structured results.",
    nodeCount: 4,
    tiers: ["medium"],
    highlights: ["Agent", "Shell"],
    previewNodes: [
      { id: "s", x: 14, y: 34, kind: "start", shortLabel: "Start" },
      { id: "a", x: 66, y: 34, kind: "agent", shortLabel: "Agent" },
      { id: "sh", x: 118, y: 34, kind: "shell", shortLabel: "Shell" },
      { id: "e", x: 170, y: 34, kind: "end", shortLabel: "End" },
    ],
    previewEdges: [
      { from: "s", to: "a" },
      { from: "a", to: "sh" },
      { from: "sh", to: "e" },
    ],
  },
  {
    id: "pr-review-router",
    title: "PR Review & Risk Router",
    category: "Code Review",
    description:
      "Analyze diff risk, route high-risk PRs through deep security review + human approval, and fast-track low-risk changes.",
    nodeCount: 9,
    tiers: ["high", "medium", "low"],
    highlights: ["Gate", "Approval", "Join"],
    previewNodes: [
      { id: "s", x: 8, y: 34, kind: "start", shortLabel: "Start" },
      { id: "an", x: 46, y: 34, kind: "agent", shortLabel: "Risk" },
      { id: "g", x: 84, y: 34, kind: "gate", shortLabel: "Gate" },
      { id: "hi", x: 116, y: 12, kind: "agent", shortLabel: "Audit" },
      { id: "ap", x: 148, y: 12, kind: "approval", shortLabel: "Appr" },
      { id: "lo", x: 130, y: 56, kind: "agent", shortLabel: "Quick" },
      { id: "j", x: 176, y: 34, kind: "join", shortLabel: "Join" },
      { id: "e", x: 204, y: 34, kind: "end", shortLabel: "End" },
    ],
    previewEdges: [
      { from: "s", to: "an" },
      { from: "an", to: "g" },
      { from: "g", to: "hi" },
      { from: "g", to: "lo" },
      { from: "hi", to: "ap" },
      { from: "ap", to: "j" },
      { from: "lo", to: "j" },
      { from: "j", to: "e" },
    ],
  },
  {
    id: "test-fix-loop",
    title: "Test-Fix Loop with Approval",
    category: "Quality",
    description:
      "Run tests, iterate through up to 3 bounded agent fix + retest rounds on failure, then ask for approval before keeping edits.",
    nodeCount: 9,
    tiers: ["medium"],
    highlights: ["Loop (3x)", "Approval"],
    previewNodes: [
      { id: "s", x: 10, y: 36, kind: "start", shortLabel: "Start" },
      { id: "t", x: 48, y: 36, kind: "shell", shortLabel: "Test" },
      { id: "g", x: 86, y: 36, kind: "gate", shortLabel: "Pass?" },
      { id: "ok", x: 128, y: 12, kind: "end", shortLabel: "Green" },
      { id: "lp", x: 126, y: 54, kind: "loop", shortLabel: "Loop" },
      { id: "ap", x: 164, y: 54, kind: "approval", shortLabel: "Keep?" },
      { id: "e", x: 202, y: 54, kind: "end", shortLabel: "Done" },
    ],
    previewEdges: [
      { from: "s", to: "t" },
      { from: "t", to: "g" },
      { from: "g", to: "ok" },
      { from: "g", to: "lp" },
      { from: "lp", to: "ap" },
      { from: "ap", to: "e" },
    ],
  },
  {
    id: "parallel-audit",
    title: "Parallel Audit & Synthesis",
    category: "Code Review",
    description:
      "Fan out into parallel Security and Performance audits, join both tracks, and synthesize a prioritized action plan.",
    nodeCount: 6,
    tiers: ["high", "medium"],
    highlights: ["Fan-out", "Join (all)"],
    previewNodes: [
      { id: "s", x: 12, y: 34, kind: "start", shortLabel: "Start" },
      { id: "sec", x: 58, y: 14, kind: "agent", shortLabel: "Sec" },
      { id: "prf", x: 58, y: 54, kind: "agent", shortLabel: "Perf" },
      { id: "j", x: 108, y: 34, kind: "join", shortLabel: "Join" },
      { id: "syn", x: 150, y: 34, kind: "agent", shortLabel: "Synth" },
      { id: "e", x: 194, y: 34, kind: "end", shortLabel: "End" },
    ],
    previewEdges: [
      { from: "s", to: "sec" },
      { from: "s", to: "prf" },
      { from: "sec", to: "j" },
      { from: "prf", to: "j" },
      { from: "j", to: "syn" },
      { from: "syn", to: "e" },
    ],
  },
  {
    id: "batch-triage",
    title: "Batch Issue Triage (For-Each)",
    category: "Batch",
    description:
      "Collect matching items as a JSON array, triage every item with a For-Each controller, and compile a consolidated summary.",
    nodeCount: 5,
    tiers: ["medium", "low"],
    highlights: ["For-Each", "Batch"],
    previewNodes: [
      { id: "s", x: 10, y: 34, kind: "start", shortLabel: "Start" },
      { id: "g", x: 54, y: 34, kind: "agent", shortLabel: "Gather" },
      { id: "fe", x: 100, y: 34, kind: "foreach", shortLabel: "Each" },
      { id: "c", x: 148, y: 34, kind: "agent", shortLabel: "Report" },
      { id: "e", x: 194, y: 34, kind: "end", shortLabel: "End" },
    ],
    previewEdges: [
      { from: "s", to: "g" },
      { from: "g", to: "fe" },
      { from: "fe", to: "c" },
      { from: "c", to: "e" },
    ],
  },
];
