import type { WorkflowFile } from "@devchestra/schema";
import { describe, expect, it } from "vitest";
import { computeAutoLayout } from "../src/editor/model/autoLayout.js";
import { createEditorModel } from "../src/editor/model/store.js";
import type { Position } from "../src/editor/model/types.js";

function makeWorkflow(
  nodes: WorkflowFile["graph"]["nodes"],
  edges: WorkflowFile["graph"]["edges"],
): WorkflowFile {
  return {
    schemaVersion: 1,
    id: "layout-test",
    name: "Layout test",
    graph: { nodes, edges },
  };
}

function at(map: Record<string, Position>, id: string): Position {
  const pos = map[id];
  if (pos === undefined) throw new Error(`Missing position for node "${id}"`);
  return pos;
}

describe("computeAutoLayout", () => {
  it("returns empty map for empty workflows", () => {
    expect(computeAutoLayout(makeWorkflow([], []))).toEqual({});
  });

  it("lays out a linear workflow deterministically left-to-right and top-to-bottom on an 8px grid", () => {
    const file = makeWorkflow(
      [
        { id: "start", type: "start", name: "Start", params: [], ui: { x: 400, y: 400 } },
        {
          id: "step1",
          type: "shell",
          name: "Step 1",
          command: "echo 1",
          ui: { x: 10, y: 300 },
        },
        {
          id: "step2",
          type: "shell",
          name: "Step 2",
          command: "echo 2",
          ui: { x: 700, y: 12 },
        },
        {
          id: "end",
          type: "end",
          name: "End",
          status: "success",
          result: "{}",
          ui: { x: 0, y: 0 },
        },
      ],
      [
        { id: "e1", from: "start", to: "step1" },
        { id: "e2", from: "step1", to: "step2" },
        { id: "e3", from: "step2", to: "end" },
      ],
    );

    const lr = computeAutoLayout(file, { direction: "LR" });
    const lrRepeat = computeAutoLayout(file, { direction: "LR" });
    expect(lr).toEqual(lrRepeat);

    expect(at(lr, "start").x).toBeLessThan(at(lr, "step1").x);
    expect(at(lr, "step1").x).toBeLessThan(at(lr, "step2").x);
    expect(at(lr, "step2").x).toBeLessThan(at(lr, "end").x);
    expect(at(lr, "start").y).toBe(at(lr, "step1").y);
    expect(at(lr, "step1").y).toBe(at(lr, "end").y);

    for (const pos of Object.values(lr)) {
      expect(pos.x % 8).toBe(0);
      expect(pos.y % 8).toBe(0);
    }

    const tb = computeAutoLayout(file, { direction: "TB" });
    expect(at(tb, "start").y).toBeLessThan(at(tb, "step1").y);
    expect(at(tb, "step1").y).toBeLessThan(at(tb, "step2").y);
    expect(at(tb, "step2").y).toBeLessThan(at(tb, "end").y);
    expect(at(tb, "start").x).toBe(at(tb, "end").x);
  });

  it("places diamond/join parallel branches symmetrically and separates them vertically in LR mode", () => {
    const file = makeWorkflow(
      [
        { id: "start", type: "start", name: "Start", params: [] },
        { id: "sec", type: "shell", name: "Security", command: "echo sec" },
        { id: "perf", type: "shell", name: "Perf", command: "echo perf" },
        { id: "join", type: "join", name: "Join", mode: "all", inputs: ["a", "b"] },
        { id: "end", type: "end", name: "End", status: "success", result: "{}" },
      ],
      [
        { id: "e1", from: "start", to: "sec" },
        { id: "e2", from: "start", to: "perf" },
        { id: "e3", from: "sec", to: "join.a" },
        { id: "e4", from: "perf", to: "join.b" },
        { id: "e5", from: "join", to: "end" },
      ],
    );

    const lr = computeAutoLayout(file, { direction: "LR" });
    expect(at(lr, "sec").x).toBe(at(lr, "perf").x);
    expect(at(lr, "sec").y).toBeLessThan(at(lr, "perf").y);
    expect(at(lr, "start").x).toBeLessThan(at(lr, "sec").x);
    expect(at(lr, "sec").x).toBeLessThan(at(lr, "join").x);
    expect(at(lr, "join").x).toBeLessThan(at(lr, "end").x);
    expect(at(lr, "start").y).toBeGreaterThan(at(lr, "sec").y);
    expect(at(lr, "start").y).toBeLessThan(at(lr, "perf").y);

    const tb = computeAutoLayout(file, { direction: "TB" });
    expect(at(tb, "sec").y).toBe(at(tb, "perf").y);
    expect(at(tb, "sec").x).toBeLessThan(at(tb, "perf").x);
    expect(at(tb, "start").y).toBeLessThan(at(tb, "sec").y);
    expect(at(tb, "sec").y).toBeLessThan(at(tb, "join").y);
  });

  it("preserves gate branch ordering so primary branch stays above otherwise branch", () => {
    const file = makeWorkflow(
      [
        { id: "start", type: "start", name: "Start", params: [] },
        {
          id: "gate",
          type: "gate",
          name: "Risk gate",
          branches: [
            { id: "high", when: "true" },
            { id: "low", otherwise: true },
          ],
        },
        { id: "low_node", type: "end", name: "Low", status: "success", result: "{}" },
        { id: "high_node", type: "end", name: "High", status: "success", result: "{}" },
      ],
      [
        { id: "e1", from: "start", to: "gate" },
        { id: "e2", from: "gate.low", to: "low_node" },
        { id: "e3", from: "gate.high", to: "high_node" },
      ],
    );

    const lr = computeAutoLayout(file, { direction: "LR" });
    expect(at(lr, "high_node").y).toBeLessThan(at(lr, "low_node").y);
  });

  it("separates disconnected components cleanly with start component first", () => {
    const file = makeWorkflow(
      [
        { id: "orphan_a", type: "shell", name: "Orphan A", command: "echo a" },
        { id: "orphan_b", type: "shell", name: "Orphan B", command: "echo b" },
        { id: "start", type: "start", name: "Start", params: [] },
        { id: "end", type: "end", name: "End", status: "success", result: "{}" },
      ],
      [
        { id: "e1", from: "orphan_a", to: "orphan_b" },
        { id: "e2", from: "start", to: "end" },
      ],
    );

    const lr = computeAutoLayout(file, { direction: "LR" });
    expect(at(lr, "start").y).toBeLessThan(at(lr, "orphan_a").y);
    expect(at(lr, "orphan_a").x).toBeLessThan(at(lr, "orphan_b").x);
    expect(at(lr, "start").x).toBeLessThan(at(lr, "end").x);

    const tb = computeAutoLayout(file, { direction: "TB" });
    expect(at(tb, "start").x).toBeLessThan(at(tb, "orphan_a").x);
  });

  it("reserves vertical headroom above polling start nodes for derived probe nodes", () => {
    const file = makeWorkflow(
      [
        {
          id: "start",
          type: "start",
          name: "Polling start",
          params: [],
          polling: {
            enabled: true,
            probe: { id: "probe", type: "shell", name: "Poll", command: "echo ok" },
          },
        },
        { id: "end", type: "end", name: "End", status: "success", result: "{}" },
      ],
      [{ id: "e1", from: "start", to: "end" }],
    );

    const lr = computeAutoLayout(file, { direction: "LR" });
    expect(at(lr, "start").y).toBeGreaterThanOrEqual(200);
  });

  it("handles draft cycles without hanging", () => {
    const file = makeWorkflow(
      [
        { id: "a", type: "shell", name: "A", command: "echo a" },
        { id: "b", type: "shell", name: "B", command: "echo b" },
      ],
      [
        { id: "e1", from: "a", to: "b" },
        { id: "e2", from: "b", to: "a" },
      ],
    );

    const lr = computeAutoLayout(file, { direction: "LR" });
    expect(at(lr, "a").x).not.toBe(at(lr, "b").x);
  });

  it("executes as a single undoable EditorCommand that restores every node coordinate on Undo", () => {
    const initial = makeWorkflow(
      [
        { id: "start", type: "start", name: "Start", params: [], ui: { x: 512, y: 312 } },
        { id: "mid", type: "shell", name: "Mid", command: "echo hi", ui: { x: 24, y: 480 } },
        {
          id: "end",
          type: "end",
          name: "End",
          status: "success",
          result: "{}",
          ui: { x: 96, y: 16 },
        },
      ],
      [
        { id: "e1", from: "start", to: "mid" },
        { id: "e2", from: "mid", to: "end" },
      ],
    );

    const model = createEditorModel(initial);
    expect(model.canUndo()).toBe(false);

    const outcome = model.autoLayout("LR");
    expect(outcome.ok).toBe(true);
    expect(outcome.ok && outcome.change?.layoutOnly).toBe(true);
    expect(model.canUndo()).toBe(true);

    const laidOut = model.getFile().graph.nodes;
    expect(laidOut[0]?.ui?.x).toBeLessThan(laidOut[1]?.ui?.x as number);
    expect(laidOut[1]?.ui?.x).toBeLessThan(laidOut[2]?.ui?.x as number);

    const undone = model.undo();
    expect(undone.ok).toBe(true);
    expect(model.canUndo()).toBe(false);
    expect(model.getFile().graph.nodes.map((n) => n.ui)).toEqual([
      { x: 512, y: 312 },
      { x: 24, y: 480 },
      { x: 96, y: 16 },
    ]);

    model.redo();
    expect(model.getFile().graph.nodes.map((n) => n.ui)).toEqual(laidOut.map((n) => n.ui));
  });
});
