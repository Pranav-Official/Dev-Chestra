import type { WorkflowTemplate } from "@devchestra/api";
import type { WorkflowFile } from "@devchestra/schema";

/**
 * Curated workflow templates built on demand by `ManagedWorkflowService.create`.
 * Every production blueprint uses model tiers (`high`/`medium`/`low`) so saved
 * workflows stay portable across machines and CLI providers.
 */
export function buildBlueprintWorkflow(
  template: WorkflowTemplate,
  id: string,
  name: string,
): WorkflowFile {
  switch (template) {
    case "blank":
      return blankBlueprint(id, name);
    case "linear":
      return linearBlueprint(id, name);
    case "linear-fake":
      return linearFakeTemplate(id, name);
    case "pr-review-router":
      return prReviewRouterBlueprint(id, name);
    case "test-fix-loop":
      return testFixLoopBlueprint(id, name);
    case "parallel-audit":
      return parallelAuditBlueprint(id, name);
    case "batch-triage":
      return batchTriageBlueprint(id, name);
  }
}

function blankBlueprint(id: string, name: string): WorkflowFile {
  return {
    schemaVersion: 1,
    id,
    name,
    graph: { nodes: [], edges: [] },
  };
}

/** Legacy test fixture template preserved for backwards compatibility. */
function linearFakeTemplate(id: string, name: string): WorkflowFile {
  return {
    schemaVersion: 1,
    id,
    name,
    graph: {
      nodes: [
        {
          id: "start",
          type: "start",
          name: "Start",
          params: [],
          ui: { x: 80, y: 160 },
        },
        {
          id: "agent",
          type: "agent",
          name: "Agent",
          ui: { x: 320, y: 160 },
          cli: "codex",
          prompt: "Say hello to the run.",
          output: {
            type: "object",
            properties: {
              message: { type: "string" },
            },
            required: ["message"],
            additionalProperties: false,
          },
          permissions: { network: false, write: [] },
        },
        {
          id: "end",
          type: "end",
          name: "End",
          ui: { x: 560, y: 160 },
          status: "success",
          result: '{"message": agent.message}',
        },
      ],
      edges: [
        { id: "e1", from: "start", to: "agent" },
        { id: "e2", from: "agent", to: "end" },
      ],
    },
  };
}

function linearBlueprint(id: string, name: string): WorkflowFile {
  return {
    schemaVersion: 1,
    id,
    name,
    description:
      "Sequential agent and shell pipeline: inspect the project, capture git status, and return a concise summary.",
    graph: {
      nodes: [
        {
          id: "start",
          type: "start",
          name: "Start",
          ui: { x: 64, y: 160 },
          params: [
            {
              name: "goal",
              type: "string",
              default: "Summarize recent changes and highlight any risks",
              required: true,
            },
          ],
        },
        {
          id: "agent",
          type: "agent",
          name: "Analyze task",
          ui: { x: 320, y: 160 },
          tier: "medium",
          prompt:
            "Investigate this project for the goal: {{ start.goal }}. Inspect relevant files without editing them and return a concise structured report.",
          output: {
            type: "object",
            properties: {
              summary: { type: "string", description: "Concise summary of findings." },
              nextSteps: {
                type: "array",
                items: { type: "string" },
                maxItems: 10,
                description: "Recommended follow-up actions.",
              },
            },
            required: ["summary", "nextSteps"],
            additionalProperties: false,
          },
          permissions: { network: false, write: [] },
          limits: { timeoutMin: 15 },
        },
        {
          id: "status_check",
          type: "shell",
          name: "Check git status",
          ui: { x: 576, y: 160 },
          command: "git status --short",
          timeoutMin: 2,
          allowFailure: true,
        },
        {
          id: "end",
          type: "end",
          name: "Done",
          ui: { x: 832, y: 160 },
          status: "success",
          result:
            '{"summary": agent.summary, "nextSteps": agent.nextSteps, "gitStatus": status_check.stdout}',
        },
      ],
      edges: [
        { id: "e-start-agent", from: "start", to: "agent" },
        { id: "e-agent-status", from: "agent", to: "status_check" },
        { id: "e-status-end", from: "status_check", to: "end" },
      ],
    },
  };
}

function prReviewRouterBlueprint(id: string, name: string): WorkflowFile {
  return {
    schemaVersion: 1,
    id,
    name,
    description:
      "Assess pull request diff risk, route high-risk changes through deep security review + human approval, and fast-track low-risk updates.",
    graph: {
      nodes: [
        {
          id: "start",
          type: "start",
          name: "Start PR review",
          ui: { x: 64, y: 176 },
          params: [
            {
              name: "branch",
              type: "string",
              default: "HEAD",
              required: true,
            },
            {
              name: "baseRef",
              type: "string",
              default: "main",
              required: true,
            },
          ],
        },
        {
          id: "analyze_diff",
          type: "agent",
          name: "Analyze diff & risk",
          ui: { x: 320, y: 176 },
          tier: "medium",
          prompt:
            "Inspect the diff between {{ start.baseRef }} and {{ start.branch }}. Classify overall risk as 'high' (auth, security, migrations, concurrency, public API) or 'low', summarize the change, and list affected areas. Do not modify files.",
          output: {
            type: "object",
            properties: {
              riskLevel: { type: "string", enum: ["low", "high"] },
              summary: { type: "string" },
              changedAreas: { type: "array", items: { type: "string" }, maxItems: 16 },
            },
            required: ["riskLevel", "summary", "changedAreas"],
            additionalProperties: false,
          },
          permissions: { network: false, write: [] },
          limits: { timeoutMin: 15 },
        },
        {
          id: "risk_gate",
          type: "gate",
          name: "Risk router",
          ui: { x: 576, y: 176 },
          branches: [
            { id: "high", when: 'analyze_diff.riskLevel = "high"' },
            { id: "low", otherwise: true },
          ],
        },
        {
          id: "deep_review",
          type: "agent",
          name: "Deep security review",
          ui: { x: 832, y: 72 },
          tier: "high",
          prompt:
            "Perform a thorough security and correctness audit of {{ start.branch }} against {{ start.baseRef }}. Initial summary: {{ analyze_diff.summary }}. Identify concrete vulnerabilities, edge cases, and rollback risks without modifying files.",
          output: {
            type: "object",
            properties: {
              verdict: { type: "string" },
              findings: { type: "array", items: { type: "string" }, maxItems: 20 },
            },
            required: ["verdict", "findings"],
            additionalProperties: false,
          },
          permissions: { network: false, write: [] },
          limits: { timeoutMin: 20 },
        },
        {
          id: "approval_gate",
          type: "approval",
          name: "Approve high-risk PR",
          ui: { x: 1088, y: 72 },
          message:
            "High-risk PR review for {{ start.branch }}.\nSummary: {{ analyze_diff.summary }}\nSecurity verdict: {{ deep_review.verdict }}\nApprove to complete review, or reject to block merge.",
          criteria: [
            "All critical security findings are resolved or tracked",
            "Migration or rollback impact is verified",
          ],
          irreversible: false,
        },
        {
          id: "quick_check",
          type: "agent",
          name: "Quick sanity check",
          ui: { x: 960, y: 280 },
          tier: "low",
          prompt:
            "Perform a lightweight sanity check on {{ start.branch }} (summary: {{ analyze_diff.summary }}). Confirm formatting, naming, and test coverage look healthy. Do not modify files.",
          output: {
            type: "object",
            properties: {
              verdict: { type: "string" },
              notes: { type: "array", items: { type: "string" }, maxItems: 10 },
            },
            required: ["verdict", "notes"],
            additionalProperties: false,
          },
          permissions: { network: false, write: [] },
          limits: { timeoutMin: 10 },
        },
        {
          id: "merge_review",
          type: "join",
          name: "Merge review path",
          ui: { x: 1344, y: 200 },
          mode: "first",
          inputs: ["high_risk", "low_risk"],
          output: { type: "object", additionalProperties: true },
        },
        {
          id: "done",
          type: "end",
          name: "Review approved",
          ui: { x: 1600, y: 200 },
          status: "success",
          result:
            '{"branch": start.branch, "riskLevel": analyze_diff.riskLevel, "summary": analyze_diff.summary, "outcome": merge_review}',
        },
        {
          id: "blocked",
          type: "end",
          name: "Review blocked",
          ui: { x: 1344, y: 24 },
          status: "rejected",
          result:
            '{"branch": start.branch, "riskLevel": "high", "summary": analyze_diff.summary, "verdict": deep_review.verdict}',
        },
      ],
      edges: [
        { id: "e-start-analyze", from: "start", to: "analyze_diff" },
        { id: "e-analyze-gate", from: "analyze_diff", to: "risk_gate" },
        { id: "e-gate-high", from: "risk_gate.high", to: "deep_review" },
        { id: "e-gate-low", from: "risk_gate.low", to: "quick_check" },
        { id: "e-deep-approval", from: "deep_review", to: "approval_gate" },
        { id: "e-approval-join", from: "approval_gate", to: "merge_review.high_risk" },
        { id: "e-approval-blocked", from: "approval_gate.rejected", to: "blocked" },
        { id: "e-quick-join", from: "quick_check", to: "merge_review.low_risk" },
        { id: "e-join-done", from: "merge_review", to: "done" },
      ],
    },
  };
}

function testFixLoopBlueprint(id: string, name: string): WorkflowFile {
  return {
    schemaVersion: 1,
    id,
    name,
    description:
      "Run the test suite, iteratively fix failures up to 3 bounded rounds, and ask for human approval before accepting the changes.",
    graph: {
      nodes: [
        {
          id: "start",
          type: "start",
          name: "Start",
          ui: { x: 64, y: 192 },
          params: [],
        },
        {
          id: "run_tests",
          type: "shell",
          name: "Run tests",
          ui: { x: 320, y: 192 },
          command: "npm test --silent",
          timeoutMin: 15,
          allowFailure: true,
        },
        {
          id: "tests_gate",
          type: "gate",
          name: "Tests passing?",
          ui: { x: 576, y: 192 },
          branches: [
            { id: "passing", when: "run_tests.exitCode = 0" },
            { id: "failing", otherwise: true },
          ],
        },
        {
          id: "already_passing",
          type: "end",
          name: "Already passing",
          ui: { x: 832, y: 64 },
          status: "success",
          result: '{"outcome": "already_passing"}',
        },
        {
          id: "fix_loop",
          type: "loop",
          name: "Fix & retest loop",
          ui: { x: 832, y: 240 },
          mode: "repeatUntil",
          maxIterations: 3,
          initialState: '{"failure": run_tests.stdout}',
          result:
            '{"testExit": retest.exitCode, "summary": fix_agent.summary, "failure": retest.stdout}',
          until: "result.testExit = 0",
          nextState: '{"failure": result.failure}',
          output: {
            type: "object",
            properties: {
              testExit: { type: "integer" },
              summary: { type: "string" },
              failure: { type: "string" },
            },
            required: ["testExit", "summary", "failure"],
            additionalProperties: false,
          },
          body: {
            nodes: [
              {
                id: "start",
                type: "start",
                name: "Start round",
                ui: { x: 48, y: 120 },
                params: [],
              },
              {
                id: "fix_agent",
                type: "agent",
                name: "Fix failing tests",
                ui: { x: 304, y: 120 },
                tier: "medium",
                prompt:
                  "Round {{ loop.iteration }} of {{ loop.maxIterations }}. Diagnose the root cause of the test failure below and apply the minimal fix in the workspace without weakening tests.\nFailure output:\n{{ loop.state.failure }}",
                output: {
                  type: "object",
                  properties: {
                    summary: { type: "string", description: "What was changed and why." },
                  },
                  required: ["summary"],
                  additionalProperties: false,
                },
                permissions: { network: false, write: ["workspace"] },
                limits: { timeoutMin: 20 },
              },
              {
                id: "retest",
                type: "shell",
                name: "Retest suite",
                ui: { x: 560, y: 120 },
                command: "npm test --silent",
                timeoutMin: 15,
                allowFailure: true,
              },
              {
                id: "end",
                type: "end",
                name: "End round",
                ui: { x: 816, y: 120 },
                status: "success",
                result: "{}",
              },
            ],
            edges: [
              { id: "b-start-fix", from: "start", to: "fix_agent" },
              { id: "b-fix-retest", from: "fix_agent", to: "retest" },
              { id: "b-retest-end", from: "retest", to: "end" },
            ],
          },
        },
        {
          id: "keep_changes",
          type: "approval",
          name: "Keep changes?",
          ui: { x: 1088, y: 192 },
          message:
            "Tests passed after {{ fix_loop.iterations }} round(s).\nLatest fix: {{ fix_loop.result.summary }}\nApprove to accept these changes, or reject to discard.",
          criteria: ["Root cause is fixed cleanly", "Existing test assertions remain intact"],
          irreversible: false,
        },
        {
          id: "fixed",
          type: "end",
          name: "Fixed",
          ui: { x: 1344, y: 120 },
          status: "success",
          result:
            '{"outcome": "fixed", "iterations": fix_loop.iterations, "summary": fix_loop.result.summary}',
        },
        {
          id: "declined",
          type: "end",
          name: "Declined",
          ui: { x: 1344, y: 264 },
          status: "rejected",
          result: '{"outcome": "declined"}',
        },
        {
          id: "exhausted",
          type: "end",
          name: "Still failing",
          ui: { x: 1088, y: 368 },
          status: "failed",
          result: '{"outcome": "still_failing", "lastOutput": fix_loop.result.failure}',
        },
      ],
      edges: [
        { id: "e-start-tests", from: "start", to: "run_tests" },
        { id: "e-tests-gate", from: "run_tests", to: "tests_gate" },
        { id: "e-gate-passing", from: "tests_gate.passing", to: "already_passing" },
        { id: "e-gate-failing", from: "tests_gate.failing", to: "fix_loop" },
        { id: "e-loop-approve", from: "fix_loop", to: "keep_changes" },
        { id: "e-loop-exhausted", from: "fix_loop.exhausted", to: "exhausted" },
        { id: "e-approve-fixed", from: "keep_changes", to: "fixed" },
        { id: "e-approve-declined", from: "keep_changes.rejected", to: "declined" },
      ],
    },
  };
}

function parallelAuditBlueprint(id: string, name: string): WorkflowFile {
  return {
    schemaVersion: 1,
    id,
    name,
    description:
      "Fan out into parallel Security and Performance audits, join both reports, and synthesize a prioritized action plan.",
    graph: {
      nodes: [
        {
          id: "start",
          type: "start",
          name: "Start audit",
          ui: { x: 64, y: 176 },
          params: [
            {
              name: "scope",
              type: "string",
              default: "entire repository",
              required: true,
            },
          ],
        },
        {
          id: "security_audit",
          type: "agent",
          name: "Security Audit",
          ui: { x: 336, y: 80 },
          tier: "medium",
          prompt:
            "Audit {{ start.scope }} for security issues: injection vectors, auth/session boundaries, secret handling, and unsafe defaults. Read-only inspection only.",
          output: {
            type: "object",
            properties: {
              summary: { type: "string" },
              findings: { type: "array", items: { type: "string" }, maxItems: 20 },
            },
            required: ["summary", "findings"],
            additionalProperties: false,
          },
          permissions: { network: false, write: [] },
          limits: { timeoutMin: 15 },
        },
        {
          id: "performance_audit",
          type: "agent",
          name: "Performance Audit",
          ui: { x: 336, y: 272 },
          tier: "medium",
          prompt:
            "Audit {{ start.scope }} for performance bottlenecks: N+1 queries, blocking I/O, unnecessary renders, memory retention, and slow hot paths. Read-only inspection only.",
          output: {
            type: "object",
            properties: {
              summary: { type: "string" },
              hotspots: { type: "array", items: { type: "string" }, maxItems: 20 },
            },
            required: ["summary", "hotspots"],
            additionalProperties: false,
          },
          permissions: { network: false, write: [] },
          limits: { timeoutMin: 15 },
        },
        {
          id: "join_audits",
          type: "join",
          name: "Join audits",
          ui: { x: 608, y: 176 },
          mode: "all",
          inputs: ["security", "performance"],
        },
        {
          id: "synthesizer",
          type: "agent",
          name: "Synthesize report",
          ui: { x: 864, y: 176 },
          tier: "high",
          prompt:
            "Combine both audit tracks into a prioritized engineering action plan for {{ start.scope }}.\nSecurity summary: {{ security_audit.summary }}\nPerformance summary: {{ performance_audit.summary }}\nGroup recommendations by impact and effort without modifying files.",
          output: {
            type: "object",
            properties: {
              executiveSummary: { type: "string" },
              topPriorities: { type: "array", items: { type: "string" }, maxItems: 12 },
            },
            required: ["executiveSummary", "topPriorities"],
            additionalProperties: false,
          },
          permissions: { network: false, write: [] },
          limits: { timeoutMin: 15 },
        },
        {
          id: "done",
          type: "end",
          name: "Audit complete",
          ui: { x: 1120, y: 176 },
          status: "success",
          result:
            '{"executiveSummary": synthesizer.executiveSummary, "topPriorities": synthesizer.topPriorities, "securityFindings": security_audit.findings, "performanceHotspots": performance_audit.hotspots}',
        },
      ],
      edges: [
        { id: "e-start-security", from: "start", to: "security_audit" },
        { id: "e-start-performance", from: "start", to: "performance_audit" },
        { id: "e-security-join", from: "security_audit", to: "join_audits.security" },
        { id: "e-performance-join", from: "performance_audit", to: "join_audits.performance" },
        { id: "e-join-synthesizer", from: "join_audits", to: "synthesizer" },
        { id: "e-synthesizer-done", from: "synthesizer", to: "done" },
      ],
    },
  };
}

function batchTriageBlueprint(id: string, name: string): WorkflowFile {
  return {
    schemaVersion: 1,
    id,
    name,
    description:
      "Gather a structured list of items, triage every item sequentially inside a For-Each controller, and compile a consolidated summary.",
    graph: {
      nodes: [
        {
          id: "start",
          type: "start",
          name: "Start triage",
          ui: { x: 64, y: 168 },
          params: [
            {
              name: "query",
              type: "string",
              default: "TODO and FIXME comments across src/",
              required: true,
            },
          ],
        },
        {
          id: "gather_items",
          type: "agent",
          name: "Gather items",
          ui: { x: 320, y: 168 },
          tier: "low",
          prompt:
            "Search the repository for items matching: {{ start.query }}. Return up to 15 concrete items as a JSON array with id, title, and location. Do not modify files.",
          output: {
            type: "object",
            properties: {
              items: {
                type: "array",
                maxItems: 15,
                items: {
                  type: "object",
                  properties: {
                    id: { type: "string" },
                    title: { type: "string" },
                    location: { type: "string" },
                  },
                  required: ["id", "title", "location"],
                  additionalProperties: false,
                },
              },
            },
            required: ["items"],
            additionalProperties: false,
          },
          permissions: { network: false, write: [] },
          limits: { timeoutMin: 10 },
        },
        {
          id: "triage_each",
          type: "foreach",
          name: "Triage each item",
          ui: { x: 584, y: 168 },
          source: { kind: "expression", expression: "gather_items.items" },
          maxItems: 50,
          onItemFailure: "continue",
          result:
            '{"id": foreach.item.id, "priority": triage_item.priority, "recommendation": triage_item.recommendation}',
          output: {
            type: "object",
            properties: {
              id: { type: "string" },
              priority: { type: "string", enum: ["p0", "p1", "p2", "p3"] },
              recommendation: { type: "string" },
            },
            required: ["id", "priority", "recommendation"],
            additionalProperties: false,
          },
          body: {
            nodes: [
              {
                id: "start",
                type: "start",
                name: "Start item",
                ui: { x: 48, y: 120 },
                params: [],
              },
              {
                id: "triage_item",
                type: "agent",
                name: "Triage item",
                ui: { x: 312, y: 120 },
                tier: "medium",
                prompt:
                  "Triage item #{{ foreach.index }} ({{ foreach.item.id }}): {{ foreach.item.title }} at {{ foreach.item.location }}. Assign a priority (p0-p3) and concrete next step. Do not modify files.",
                output: {
                  type: "object",
                  properties: {
                    priority: { type: "string", enum: ["p0", "p1", "p2", "p3"] },
                    recommendation: { type: "string" },
                  },
                  required: ["priority", "recommendation"],
                  additionalProperties: false,
                },
                permissions: { network: false, write: [] },
                limits: { timeoutMin: 10 },
              },
              {
                id: "end",
                type: "end",
                name: "End item",
                ui: { x: 576, y: 120 },
                status: "success",
                result: "{}",
              },
            ],
            edges: [
              { id: "b-start-triage", from: "start", to: "triage_item" },
              { id: "b-triage-end", from: "triage_item", to: "end" },
            ],
          },
        },
        {
          id: "compile_summary",
          type: "agent",
          name: "Compile summary",
          ui: { x: 856, y: 168 },
          tier: "medium",
          prompt:
            "Compile an executive triage report for '{{ start.query }}'. Processed {{ triage_each.summary.succeeded }} of {{ triage_each.summary.total }} items. Summarize urgent priorities and suggested groupings without modifying files.",
          output: {
            type: "object",
            properties: {
              overview: { type: "string" },
              urgentItems: { type: "array", items: { type: "string" }, maxItems: 15 },
            },
            required: ["overview", "urgentItems"],
            additionalProperties: false,
          },
          permissions: { network: false, write: [] },
          limits: { timeoutMin: 10 },
        },
        {
          id: "done",
          type: "end",
          name: "Report ready",
          ui: { x: 1120, y: 168 },
          status: "success",
          result:
            '{"overview": compile_summary.overview, "urgentItems": compile_summary.urgentItems, "counts": triage_each.summary}',
        },
      ],
      edges: [
        { id: "e-start-gather", from: "start", to: "gather_items" },
        { id: "e-gather-foreach", from: "gather_items", to: "triage_each" },
        { id: "e-foreach-compile", from: "triage_each", to: "compile_summary" },
        { id: "e-compile-done", from: "compile_summary", to: "done" },
      ],
    },
  };
}
