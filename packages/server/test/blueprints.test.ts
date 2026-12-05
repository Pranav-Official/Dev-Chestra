import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkflowTemplate } from "@devchestra/api";
import {
  normalizeWorkflow,
  parseWorkflowDraft,
  serializeWorkflow,
  validateWorkflow,
  workflowNodes,
} from "@devchestra/schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildBlueprintWorkflow } from "../src/workflows/blueprints.js";
import { ManagedWorkflowService, type WorkflowProject } from "../src/workflows/service.js";

const PRODUCTION_BLUEPRINTS: readonly Exclude<WorkflowTemplate, "blank" | "linear-fake">[] = [
  "linear",
  "pr-review-router",
  "test-fix-loop",
  "parallel-audit",
  "batch-triage",
];

describe("workflow blueprints", () => {
  for (const template of PRODUCTION_BLUEPRINTS) {
    describe(`blueprint "${template}"`, () => {
      it("parses, serializes, normalizes, and validates with zero errors for git and folder projects", () => {
        const workflow = buildBlueprintWorkflow(
          template,
          `bp-${template}`,
          `Blueprint ${template}`,
        );
        const parsed = parseWorkflowDraft(workflow);
        expect(parsed.ok, parsed.ok ? "" : parsed.error.message).toBe(true);
        if (!parsed.ok) return;

        const serialized = serializeWorkflow(parsed.value);
        expect(serialized.ok, serialized.ok ? "" : serialized.error.message).toBe(true);

        for (const projectKind of ["git", "folder"] as const) {
          const report = validateWorkflow(parsed.value, { projectKind });
          expect(report.errors, `${template} (${projectKind})`).toEqual([]);
          expect(report.ok, `${template} (${projectKind})`).toBe(true);
        }

        const normalized = normalizeWorkflow(parsed.value);
        expect(normalized.ok, normalized.ok ? "" : normalized.error.message).toBe(true);
      });

      it("uses model tiers on every agent node and snapped non-overlapping top-level coordinates", () => {
        const workflow = buildBlueprintWorkflow(
          template,
          `bp-${template}`,
          `Blueprint ${template}`,
        );
        const agents = [...workflowNodes(workflow.graph)].filter((node) => node.type === "agent");
        expect(agents.length).toBeGreaterThan(0);
        for (const agent of agents) {
          expect(agent).toHaveProperty("tier");
          expect(agent).not.toHaveProperty("cli");
        }

        const coords = new Set<string>();
        for (const node of workflow.graph.nodes) {
          const x = node.ui?.x;
          const y = node.ui?.y;
          expect(typeof x, `${template}:${node.id}.x`).toBe("number");
          expect(typeof y, `${template}:${node.id}.y`).toBe("number");
          expect((x as number) % 8, `${template}:${node.id}.x snapped`).toBe(0);
          expect((y as number) % 8, `${template}:${node.id}.y snapped`).toBe(0);
          const key = `${x},${y}`;
          expect(coords.has(key), `${template} duplicate coord ${key}`).toBe(false);
          coords.add(key);
        }
      });
    });
  }

  it("creates blank and linear-fake templates cleanly", () => {
    const blank = buildBlueprintWorkflow("blank", "empty", "Empty");
    expect(blank.graph.nodes).toEqual([]);
    expect(blank.graph.edges).toEqual([]);

    const linearFake = buildBlueprintWorkflow("linear-fake", "legacy", "Legacy");
    expect(validateWorkflow(linearFake).ok).toBe(true);
    expect(linearFake.graph.nodes).toHaveLength(3);
  });

  describe("ManagedWorkflowService end-to-end creation", () => {
    let root: string;
    let dataDir: string;
    let projectPath: string;
    let service: ManagedWorkflowService;
    let project: WorkflowProject;

    beforeEach(async () => {
      root = await mkdtemp(join(tmpdir(), "devchestra-blueprints-"));
      dataDir = join(root, "data");
      projectPath = join(root, "project");
      await mkdir(dataDir, { recursive: true });
      await mkdir(projectPath, { recursive: true });
      service = new ManagedWorkflowService({ dataDir });
      project = { id: "p1", path: projectPath, kind: "git", missing: false };
    });

    afterEach(async () => {
      await rm(root, { recursive: true, force: true });
    });

    it("creates and persists every curated blueprint with zero validation errors", async () => {
      for (const template of PRODUCTION_BLUEPRINTS) {
        const doc = await service.create(project, {
          name: `My ${template}`,
          template,
        });
        expect(doc.validation.ok, template).toBe(true);
        expect(doc.validation.errors, template).toEqual([]);
        const loaded = service.get(project, doc.workflow.id);
        expect(loaded.workflow.id).toBe(doc.workflow.id);
        expect(loaded.validation.ok).toBe(true);
      }

      const listed = service.listPage(project, { limit: 50 });
      expect(listed.items).toHaveLength(PRODUCTION_BLUEPRINTS.length);
      for (const item of listed.items) {
        expect(item.validationSummary.ok).toBe(true);
        expect(item.validationSummary.errors).toBe(0);
      }
    });
  });
});
