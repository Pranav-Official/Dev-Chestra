import { readFile, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import {
  ApiClient,
  ApiTransportError,
  type CatalogCli,
  type DecisionTestRequest,
  type GateTestRequest,
  WAIT_UNTIL,
  type WaitUntil,
  type WorkflowGroupsDocument,
} from "@devchestra/api";
import { parsePath, parseQualifiedWorkflowId, RUN_STATUSES } from "@devchestra/core";
import {
  isModelTierId,
  isProdCliId,
  MODEL_TIERS,
  PROD_CLIS,
  parseWorkflow,
  type WorkflowFile,
  workflowJsonSchema,
} from "@devchestra/schema";
import { defaultDataDir } from "./data-dir.js";
import { fetchRunStatus } from "./run-status.js";
import { waitForRun } from "./run-wait.js";
import { attachToServer, readServerMetadata } from "./server-metadata.js";

const HELP = `Agent CLI (all commands return JSON; watch returns JSONL):
  devchestra project list|add|show|run-summaries [project] [--project PROJECT] [--source ALIAS] [--no-starters]
  devchestra workflow list|show|get|validate|create|update|save|delete|archive-runs [ID] --project PROJECT [--source ALIAS] [--file FILE] [--if-match ETAG]
  devchestra run start <WORKFLOW|ALIAS:WORKFLOW> --project PROJECT [--source ALIAS] [options]
  devchestra run list|show|status|wait|watch|events|execution|transcript|output|children|usage|cancel|resume [ID] [options]
  devchestra approval list|show|resolve [RUN-ID] [options]
  devchestra trigger list
  devchestra webhook status|arm|disarm|rotate|refresh <WORKFLOW|ALIAS:WORKFLOW> --project PROJECT [--source ALIAS]
  devchestra poll status|arm|disarm|refresh|probe <WORKFLOW|ALIAS:WORKFLOW> --project PROJECT [--source ALIAS] [--interval SECONDS]
  devchestra providers list|models|mcp [--project PROJECT] [--cli CLI]
  devchestra settings show|set|unset [TIER] [CLI] [MODEL] --project PROJECT [--scope effective|local|project]
Use --data-dir DIR to select the server. FILE may be - for stdin.
Workflow ids are bare for the built-in project source; external sources use --source ALIAS (or ALIAS:WORKFLOW for show/delete/run start).
`;

type CommandSpec = { min: number; max: number; flags: string[]; description: string };
const common = ["data-dir", "json"];
const pageFlags = ["cursor", "limit"];
export const COMMANDS: Record<string, CommandSpec> = {
  "project list": { min: 0, max: 0, flags: pageFlags, description: "List registered projects" },
  "project add": {
    min: 1,
    max: 1,
    flags: ["no-starters"],
    description: "Register a project (adds starter workflows unless --no-starters)",
  },
  "project show": {
    min: 0,
    max: 1,
    flags: ["project"],
    description: "Inspect a project and its workspaces",
  },
  "project run-summaries": {
    min: 0,
    max: 1,
    flags: ["project", "source"],
    description: "List per-workflow run history summaries (optionally --source ALIAS)",
  },
  "workflow schema": { min: 0, max: 0, flags: [], description: "Print the structural JSON schema" },
  "workflow list": {
    min: 0,
    max: 0,
    flags: ["project", "source", ...pageFlags],
    description: "List workflows (optionally --source ALIAS)",
  },
  "workflow show": {
    min: 1,
    max: 1,
    flags: ["project", "source"],
    description: "Inspect a workflow and revision (ID or ALIAS:ID, --source ALIAS)",
  },
  "workflow get": {
    min: 1,
    max: 1,
    flags: ["project", "source"],
    description: "Alias for workflow show: get a workflow document and ETag",
  },
  "workflow validate": {
    min: 0,
    max: 0,
    flags: ["project", "source", "file"],
    description: "Validate a workflow document for the selected source",
  },
  "workflow create": {
    min: 0,
    max: 0,
    flags: ["project", "source", "file"],
    description: "Create a workflow in the selected source",
  },
  "workflow update": {
    min: 1,
    max: 1,
    flags: ["project", "source", "file", "if-match"],
    description: "Update a workflow with revision fence (ID or ALIAS:ID, --source ALIAS)",
  },
  "workflow save": {
    min: 1,
    max: 1,
    flags: ["project", "source", "file", "if-match"],
    description: "Alias for workflow update: save with revision fence",
  },
  "workflow delete": {
    min: 1,
    max: 1,
    flags: ["project", "source", "if-match"],
    description: "Delete a workflow with revision fence (ID or ALIAS:ID, --source ALIAS)",
  },
  "workflow duplicate": {
    min: 1,
    max: 1,
    flags: ["project", "source", "new-id"],
    description: "Duplicate a workflow within its source (optional --new-id)",
  },
  "workflow archive-runs": {
    min: 1,
    max: 1,
    flags: ["project", "source"],
    description: "Archive completed runs of one workflow/source (ID or ALIAS:ID, --source ALIAS)",
  },
  "workflow groups-show": {
    min: 0,
    max: 0,
    flags: ["project"],
    description: "Show workflow groups",
  },
  "workflow groups-update": {
    min: 0,
    max: 0,
    flags: ["project", "file", "if-match"],
    description: "Save workflow groups with revision fence",
  },
  "gate test": {
    min: 0,
    max: 0,
    flags: ["project", "file"],
    description: "Preview a gate without starting a run",
  },
  "decision test": {
    min: 0,
    max: 0,
    flags: ["project", "file"],
    description: "Test a decision provider (makes a live paid request)",
  },
  "run start": {
    min: 1,
    max: 1,
    flags: [
      "project",
      "source",
      "params-file",
      "param",
      "workspace",
      "worktree-path",
      "idempotency-key",
      "if-match",
    ],
    description: "Start a durable run (WORKFLOW or ALIAS:WORKFLOW, --source ALIAS)",
  },
  "run list": {
    min: 0,
    max: 0,
    flags: ["project", "workflow", "source", "status", "archived", ...pageFlags],
    description: "List runs (optionally --source ALIAS)",
  },
  "run show": {
    min: 1,
    max: 1,
    flags: ["compact"],
    description: "Inspect a run (--compact for the short monitoring view)",
  },
  "run status": {
    min: 1,
    max: 1,
    flags: [],
    description: "Compact run status: health, progress, and what needs a person",
  },
  "run events": { min: 1, max: 1, flags: ["after", "limit"], description: "Page run events" },
  "run execution": { min: 1, max: 1, flags: ["path"], description: "Inspect an execution" },
  "run transcript": {
    min: 1,
    max: 1,
    flags: ["path", "tail", ...pageFlags],
    description:
      "Page an execution transcript (--tail N for the latest lines of a running node, then --cursor <endCursor> for new ones)",
  },
  "run output": { min: 2, max: 2, flags: [], description: "Inspect an output preview" },
  "run children": { min: 1, max: 1, flags: pageFlags, description: "List child runs" },
  "run foreach": {
    min: 1,
    max: 1,
    flags: ["source", ...pageFlags],
    description: "List foreach items",
  },
  "run usage": { min: 1, max: 1, flags: [], description: "Inspect execution usage" },
  "run cancel": { min: 1, max: 1, flags: [], description: "Cancel a run" },
  "run resume": {
    min: 1,
    max: 1,
    flags: [
      "retry-uncertain-shell",
      "path",
      "expected-attempt",
      "expected-generation",
      "expected-event-id",
    ],
    description:
      "Resume a run; retrying an uncertain shell requires explicit authorization and a fence",
  },
  "run wait": {
    min: 1,
    max: 1,
    flags: ["timeout", "until", "after"],
    description:
      "Block until a node finishes, a loop round completes, an approval is requested, or the run ends or pauses; returns the compact status",
  },
  "run watch": {
    min: 1,
    max: 1,
    flags: ["jsonl", "after", "timeout", "until"],
    description: "Stream run state and events",
  },
  "approval list": {
    min: 0,
    max: 0,
    flags: ["run", "project", ...pageFlags],
    description: "List approvals",
  },
  "approval show": { min: 1, max: 1, flags: ["path"], description: "Inspect an approval" },
  "approval resolve": {
    min: 1,
    max: 1,
    flags: ["path", "decision", "request-id", "expected-attempt", "expected-generation", "note"],
    description: "Resolve a fenced approval",
  },
  "trigger list": {
    min: 0,
    max: 0,
    flags: [],
    description: "List armed webhook and polling triggers across projects",
  },
  "webhook status": {
    min: 1,
    max: 1,
    flags: ["project", "source"],
    description: "Show a webhook trigger status (WORKFLOW or ALIAS:WORKFLOW)",
  },
  "webhook arm": {
    min: 1,
    max: 1,
    flags: ["project", "source"],
    description: "Arm a webhook trigger from the saved/frozen workflow",
  },
  "webhook disarm": {
    min: 1,
    max: 1,
    flags: ["project", "source"],
    description: "Disarm a webhook trigger",
  },
  "webhook rotate": {
    min: 1,
    max: 1,
    flags: ["project", "source"],
    description: "Rotate a webhook signing secret",
  },
  "webhook refresh": {
    min: 1,
    max: 1,
    flags: ["project", "source"],
    description: "Refresh an armed webhook trigger revision",
  },
  "poll status": {
    min: 1,
    max: 1,
    flags: ["project", "source"],
    description: "Show a polling trigger status (WORKFLOW or ALIAS:WORKFLOW)",
  },
  "poll arm": {
    min: 1,
    max: 1,
    flags: ["project", "source", "interval"],
    description: "Arm a polling trigger (--interval SECONDS required)",
  },
  "poll disarm": {
    min: 1,
    max: 1,
    flags: ["project", "source"],
    description: "Disarm a polling trigger",
  },
  "poll refresh": {
    min: 1,
    max: 1,
    flags: ["project", "source"],
    description: "Refresh an armed polling trigger revision",
  },
  "poll probe": {
    min: 1,
    max: 1,
    flags: ["project", "source"],
    description: "Run one polling probe now (does not start a run)",
  },
  "providers list": { min: 0, max: 0, flags: [], description: "List providers and readiness" },
  "providers models": {
    min: 0,
    max: 0,
    flags: ["project", "cli"],
    description: "List provider models",
  },
  "providers mcp": {
    min: 0,
    max: 0,
    flags: ["project", "cli"],
    description: "List configured MCP servers",
  },
};
Object.assign(COMMANDS, {
  "project remove": { min: 1, max: 1, flags: [], description: "Remove a project registration" },
  "project relink": { min: 1, max: 1, flags: ["path"], description: "Relink a project path" },
  "run context": { min: 1, max: 1, flags: pageFlags, description: "Page run context" },
  "run archive": { min: 1, max: 1, flags: [], description: "Archive a run" },
  "run restore": { min: 1, max: 1, flags: [], description: "Restore an archived run" },
  "providers refresh-models": {
    min: 0,
    max: 0,
    flags: ["project", "cli"],
    description: "Refresh provider model discovery",
  },
  "providers probe": { min: 0, max: 0, flags: ["cli"], description: "Probe provider status" },
  "settings show": {
    min: 0,
    max: 0,
    flags: ["project", "scope"],
    description:
      "Show project settings: --scope effective (default, what a run here would use), local (this machine, git-ignored) or project (committed)",
  },
  "settings set": {
    min: 2,
    max: 3,
    flags: ["project", "scope"],
    description:
      "Map a model tier to a provider: settings set <high|medium|low> <cli> [model]; --scope local (default) or project",
  },
  "settings unset": {
    min: 1,
    max: 1,
    flags: ["project", "scope"],
    description:
      "Clear a model tier mapping: settings unset <high|medium|low>; --scope local (default) or project",
  },
  "providers enable": { min: 0, max: 0, flags: ["cli"], description: "Enable a provider" },
  "providers disable": { min: 0, max: 0, flags: ["cli"], description: "Disable a provider" },
} satisfies Record<string, CommandSpec>);
/** Every run command that takes a run ID also accepts --project, to assert the run belongs to it. */
function scopeFlags(name: string, spec: CommandSpec): string[] {
  return name.startsWith("run ") && spec.min >= 1 && !spec.flags.includes("project")
    ? ["project"]
    : [];
}
export function capabilities(): unknown {
  return {
    contractVersion: 1,
    commands: Object.entries(COMMANDS).map(([name, spec]) => ({
      name: name.replace("groups-", "groups "),
      ...spec,
      flags: [...common, ...spec.flags, ...scopeFlags(name, spec)],
    })),
    nodes: [
      "start",
      "agent",
      "shell",
      "gate",
      "join",
      "approval",
      "decision",
      "loop",
      "foreach",
      "workflow",
      "end",
    ],
    workspaceModes: ["project", "new-worktree", "existing-worktree"],
    headlessServer: true,
    budgetEnforcement: false,
    schemaIsStructural: true,
  };
}
export class AgentUsageError extends Error {}
export class AgentCommandError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable: boolean,
    readonly details?: unknown,
    readonly hint?: string,
  ) {
    super(message);
  }
}
function validateCommand(positional: string[], flags: Flags): void {
  const name = positional.slice(0, 2).join(" ");
  const spec = COMMANDS[name];
  if (!spec) throw new AgentUsageError(`Unknown command: ${name}`);
  const count = positional.length - 2;
  if (count < spec.min || count > spec.max)
    throw new AgentUsageError(`Wrong number of arguments for ${name}`);
  for (const flag of Object.keys(flags))
    if (![...common, ...spec.flags, ...scopeFlags(name, spec), "help"].includes(flag))
      throw new AgentUsageError(`--${flag} is not valid for ${name}`);
  if (
    flags["retry-uncertain-shell"] !== true &&
    ["path", "expected-attempt", "expected-generation", "expected-event-id"].some(
      (key) => flags[key] !== undefined,
    ) &&
    name === "run resume"
  )
    throw new AgentUsageError("Retry fence requires --retry-uncertain-shell");
}

type Flags = Record<string, string | boolean | string[]>;
function parse(args: string[]): { positional: string[]; flags: Flags } {
  const positional: string[] = [];
  const flags: Flags = {};
  const switches = new Set([
    "json",
    "jsonl",
    "help",
    "retry-uncertain-shell",
    "no-starters",
    "compact",
  ]);
  const values = new Set([
    "data-dir",
    "project",
    "file",
    "if-match",
    "path",
    "run",
    "decision",
    "note",
    "request-id",
    "expected-attempt",
    "expected-generation",
    "after",
    "cursor",
    "limit",
    "tail",
    "params-file",
    "param",
    "idempotency-key",
    "workspace",
    "worktree-path",
    "cli",
    "scope",
    "timeout",
    "until",
    "source",
    "new-id",
    "interval",
    "status",
    "workflow",
    "archived",
    "expected-event-id",
  ]);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) break;
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const key = arg.slice(2);
    if (switches.has(key)) {
      flags[key] = true;
      continue;
    }
    if (!values.has(key)) throw new AgentUsageError(`Unknown option: ${arg}`);
    const value = args[++i];
    if (value === undefined || value.startsWith("--"))
      throw new AgentUsageError(`${arg} requires a value`);
    if (key === "param")
      flags[key] = [...(Array.isArray(flags[key]) ? (flags[key] as string[]) : []), value];
    else if (flags[key] !== undefined) throw new AgentUsageError(`${arg} supplied more than once`);
    else flags[key] = value;
  }
  return { positional, flags };
}
function value(flags: Flags, key: string): string | undefined {
  const v = flags[key];
  return typeof v === "string" ? v : undefined;
}
const PATH_EXAMPLE = "start, find#1/discover (loop round 1) or each[0]/fetch (foreach item 0)";
function required(v: string | undefined, name: string): string {
  if (!v) throw new AgentUsageError(`${name} is required`);
  return v;
}
function numberFlag(flags: Flags, key: string): number | undefined {
  const raw = value(flags, key);
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)))
    throw new AgentUsageError(`--${key} must be a nonnegative integer, for example --${key} 20`);
  return Number(raw);
}
async function readInput(file: string): Promise<unknown> {
  const text =
    file === "-"
      ? await new Promise<string>((ok, fail) => {
          let s = "";
          process.stdin.setEncoding("utf8");
          process.stdin.on("data", (x: string) => {
            s += x;
          });
          process.stdin.on("end", () => ok(s));
          process.stdin.on("error", fail);
        })
      : await readFile(file, "utf8");
  return JSON.parse(text) as unknown;
}
async function workflow(flags: Flags): Promise<WorkflowFile> {
  const raw = await readInput(required(value(flags, "file"), "--file"));
  const parsed = parseWorkflow(raw);
  if (!parsed.ok) throw parsed.error;
  return parsed.value;
}
function print(result: unknown): void {
  const record =
    typeof result === "object" && result !== null && !Array.isArray(result)
      ? { contractVersion: 1, ...result }
      : { contractVersion: 1, data: result };
  process.stdout.write(`${JSON.stringify(record)}\n`);
}
async function projectId(client: ApiClient, raw: string): Promise<string> {
  let cursor: string | undefined;
  let canonical: string | undefined;
  try {
    canonical = await realpath(resolve(raw));
  } catch {
    /* ID or missing path */
  }
  do {
    const page = await client.listProjects(cursor === undefined ? {} : { cursor });
    const found = page.items.find(
      (p) => p.id === raw || (canonical !== undefined && p.path === canonical),
    );
    if (found) return found.id;
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  throw new Error(`Project not registered: ${raw}`);
}
function exitFor(status: string): number {
  return status === "succeeded"
    ? 0
    : status === "rejected"
      ? 2
      : status === "cancelled"
        ? 3
        : status === "paused" || status === "waiting_approval"
          ? 5
          : 1;
}
const stopped = (status: string): boolean =>
  ["succeeded", "failed", "rejected", "cancelled", "paused", "waiting_approval"].includes(status);

export async function executeAgentCommands(argv: string[]): Promise<number> {
  const { positional, flags } = parse(argv);
  if (positional[0] === "workflow" && positional[1] === "groups" && positional[2])
    positional.splice(1, 2, `groups-${positional[2]}`);
  const [group, action, id, extra] = positional;
  if (flags.help || !group || !action) {
    const matches = Object.entries(COMMANDS).filter(
      ([name]) => !group || name.startsWith(`${group} `),
    );
    process.stdout.write(
      HELP +
        "\n" +
        matches
          .map(
            ([name, spec]) =>
              `  ${name.replace("groups-", "groups ")}: ${spec.description} [${[...common, ...spec.flags].map((flag) => `--${flag}`).join(" ")}]`,
          )
          .join("\n") +
        "\n",
    );
    return 0;
  }
  validateCommand(positional, flags);
  if (group === "workflow" && action === "schema") {
    print({
      schema: workflowJsonSchema(),
      schemaVersion: 1,
      semanticValidation: "Run workflow validate for graph and project rules.",
    });
    return 0;
  }
  const metadata = await readServerMetadata(resolve(value(flags, "data-dir") ?? defaultDataDir()));
  if (metadata.status !== "valid")
    throw new AgentCommandError(
      "E_SERVER_UNAVAILABLE",
      "No usable server metadata.",
      true,
      undefined,
      "Start the server with devchestra start --headless.",
    );
  await attachToServer(metadata.value, { allowHeadless: true });
  const client = new ApiClient({
    baseUrl: `http://127.0.0.1:${metadata.value.port}`,
    token: metadata.value.token,
  });
  const pid = async (): Promise<string> =>
    projectId(client, required(value(flags, "project"), "--project"));
  /** Resolve --source/alias to an explicit binding id; built-in keeps "builtin". */
  const sourceSelector = async (
    project: string,
    raw: string | undefined,
  ): Promise<string | undefined> => {
    if (raw === undefined) return undefined;
    if (raw === "builtin") return "builtin";
    const bindings = await client.listProjectWorkflowSources(project);
    const match = bindings.items.find(
      (binding) => binding.alias === raw || binding.bindingId === raw,
    );
    if (match === undefined) {
      throw new AgentUsageError(`Unknown workflow source '${raw}' for this project.`);
    }
    return match.kind === "builtin" ? "builtin" : match.bindingId;
  };
  const sourceOptions = (sourceBindingId: string | undefined) =>
    sourceBindingId === undefined ? {} : { sourceBindingId };
  const workflowRef = async (
    project: string,
    raw: string,
    flagSource: string | undefined,
  ): Promise<{ workflowId: string; sourceBindingId: string | undefined }> => {
    const qualified = parseQualifiedWorkflowId(raw);
    if (qualified !== null) {
      if (flagSource !== undefined && flagSource !== qualified.alias) {
        throw new AgentUsageError(
          `Workflow '${raw}' names source '${qualified.alias}', not --source '${flagSource}'.`,
        );
      }
      return {
        workflowId: qualified.workflowId,
        sourceBindingId: await sourceSelector(project, qualified.alias),
      };
    }
    return {
      workflowId: raw,
      sourceBindingId: await sourceSelector(project, flagSource),
    };
  };
  const runId = (): string => required(id, "run ID");
  const path = (): string => {
    const raw = value(flags, "path");
    if (!raw)
      throw new AgentUsageError(
        `--path is required: a node path such as ${PATH_EXAMPLE}. List a run's paths with: devchestra run status <run-id>`,
      );
    if (raw === "" || !parsePath(raw).ok)
      throw new AgentUsageError(
        `--path '${raw}' is not a valid node path. Expected a node id, optionally nested, such as ${PATH_EXAMPLE}`,
      );
    return raw;
  };
  const page = {
    ...(value(flags, "cursor") === undefined
      ? {}
      : { cursor: required(value(flags, "cursor"), "--cursor") }),
    ...(numberFlag(flags, "limit") === undefined ? {} : { limit: numberFlag(flags, "limit") ?? 0 }),
  };
  let result: unknown;
  if (group === "project") {
    if (action === "list") result = await client.listProjects(page);
    else if (action === "add")
      result = await client.registerProject({
        path: resolve(required(id, "project path")),
        ...(flags["no-starters"] === true ? { seedStarters: false } : {}),
      });
    else if (action === "remove")
      result = await client.removeProject(await projectId(client, required(id, "project")));
    else if (action === "relink")
      result = await client.relinkProject(await projectId(client, required(id, "project")), {
        path: resolve(path()),
      });
    else if (action === "show") {
      const p = await projectId(client, required(id ?? value(flags, "project"), "project"));
      result = {
        project: await client.getProject(p),
        workspaces: await client.listProjectWorkspaces(p),
      };
    } else if (action === "run-summaries") {
      const p = await projectId(client, required(id ?? value(flags, "project"), "project"));
      const sourceBindingId = await sourceSelector(p, value(flags, "source"));
      result = await client.projectRunSummaries(p, sourceOptions(sourceBindingId));
    } else throw new Error(`Unknown project action: ${action}`);
  } else if (group === "workflow") {
    const p = await pid();
    const sourceFlag = value(flags, "source");
    if (action === "list") {
      const sourceBindingId = await sourceSelector(p, sourceFlag);
      result = await client.listWorkflows(p, page, sourceOptions(sourceBindingId));
    } else if (action === "groups-show") result = await client.getWorkflowGroups(p);
    else if (action === "groups-update")
      result = await client.saveWorkflowGroups(
        p,
        (await readInput(required(value(flags, "file"), "--file"))) as WorkflowGroupsDocument,
        required(value(flags, "if-match"), "--if-match"),
      );
    else if (action === "show" || action === "get") {
      const ref = await workflowRef(p, required(id, "workflow ID"), sourceFlag);
      result = await client.getWorkflow(p, ref.workflowId, sourceOptions(ref.sourceBindingId));
    } else if (action === "validate") {
      const sourceBindingId = await sourceSelector(p, sourceFlag);
      const options = sourceOptions(sourceBindingId);
      const wf = await workflow(flags);
      const validation = await client.validateWorkflow(p, wf.id, { workflow: wf }, options);
      print(validation);
      return validation.validation.ok ? 0 : 4;
    } else if (action === "create") {
      const sourceBindingId = await sourceSelector(p, sourceFlag);
      const options = sourceOptions(sourceBindingId);
      const wf = await workflow(flags);
      const validation = await client.validateWorkflow(p, wf.id, { workflow: wf }, options);
      if (!validation.validation.ok) {
        print(validation);
        return 4;
      }
      result = await client.createWorkflow(p, { id: wf.id, name: wf.name, workflow: wf }, options);
    } else if (action === "update" || action === "save") {
      const ref = await workflowRef(p, required(id, "workflow ID"), sourceFlag);
      const options = sourceOptions(ref.sourceBindingId);
      const wf = await workflow(flags);
      if (wf.id !== ref.workflowId) {
        throw new AgentUsageError(
          `Workflow file id '${wf.id}' must match the update target '${ref.workflowId}'.`,
        );
      }
      const validation = await client.validateWorkflow(p, wf.id, { workflow: wf }, options);
      if (!validation.validation.ok) {
        print(validation);
        return 4;
      }
      result = await client.saveWorkflow(
        p,
        ref.workflowId,
        { workflow: wf },
        required(value(flags, "if-match"), "--if-match"),
        options,
      );
    } else if (action === "delete") {
      const ref = await workflowRef(p, required(id, "workflow ID"), sourceFlag);
      await client.deleteWorkflow(
        p,
        ref.workflowId,
        required(value(flags, "if-match"), "--if-match"),
        sourceOptions(ref.sourceBindingId),
      );
      result = { ok: true };
    } else if (action === "duplicate") {
      const ref = await workflowRef(p, required(id, "workflow ID"), sourceFlag);
      const options = sourceOptions(ref.sourceBindingId);
      const source = await client.getWorkflow(p, ref.workflowId, options);
      const existing = new Set<string>();
      let cursor: string | undefined;
      do {
        const listed = await client.listWorkflows(
          p,
          cursor === undefined ? { limit: 500 } : { limit: 500, cursor },
          options,
        );
        for (const item of listed.items) existing.add(item.id);
        cursor = listed.nextCursor ?? undefined;
      } while (cursor !== undefined);
      let nextId = value(flags, "new-id");
      if (nextId === undefined) {
        const base = `${ref.workflowId}-copy`.slice(0, 64);
        let candidate = base;
        let suffix = 2;
        while (existing.has(candidate)) {
          const tail = `-${suffix}`;
          candidate = `${ref.workflowId.slice(0, 64 - tail.length)}${tail}`;
          suffix += 1;
        }
        nextId = candidate;
      }
      const nextName = `${source.workflow.name} (Copy)`.slice(0, 200);
      const workflowDoc: WorkflowFile = { ...source.workflow, id: nextId, name: nextName };
      const validation = await client.validateWorkflow(
        p,
        nextId,
        { workflow: workflowDoc },
        options,
      );
      if (!validation.validation.ok) {
        print(validation);
        return 4;
      }
      result = await client.createWorkflow(
        p,
        { id: nextId, name: nextName, workflow: workflowDoc },
        options,
      );
    } else if (action === "archive-runs") {
      const ref = await workflowRef(p, required(id, "workflow ID"), sourceFlag);
      await client.archiveWorkflowRuns(p, ref.workflowId, sourceOptions(ref.sourceBindingId));
      result = {
        ok: true,
        projectId: p,
        workflowId: ref.workflowId,
        ...(ref.sourceBindingId === undefined ? {} : { sourceBindingId: ref.sourceBindingId }),
      };
    } else throw new Error(`Unknown workflow action: ${action}`);
  } else if (group === "gate" && action === "test") {
    result = await client.testGate(
      await pid(),
      (await readInput(required(value(flags, "file"), "--file"))) as GateTestRequest,
    );
  } else if (group === "decision" && action === "test") {
    result = await client.testDecision(
      await pid(),
      (await readInput(required(value(flags, "file"), "--file"))) as DecisionTestRequest,
    );
  } else if (group === "run") {
    if (action !== "start" && action !== "list" && value(flags, "project") !== undefined) {
      const scope = await pid();
      const owner = (await client.getRun(runId())).run.projectId;
      if (owner !== scope)
        throw new AgentCommandError(
          "E_NOT_FOUND",
          `Run ${runId()} does not belong to project ${value(flags, "project")}.`,
          false,
          { runProjectId: owner },
          "Omit --project, or pass the project this run was started in.",
        );
    }
    if (action === "start") {
      const p = await pid();
      const ref = await workflowRef(p, required(id, "workflow ID"), value(flags, "source"));
      const options = sourceOptions(ref.sourceBindingId);
      const wf = await client.getWorkflow(p, ref.workflowId, options);
      const paramsRaw = value(flags, "params-file")
        ? await readInput(required(value(flags, "params-file"), "--params-file"))
        : {};
      if (typeof paramsRaw !== "object" || paramsRaw === null || Array.isArray(paramsRaw))
        throw new AgentUsageError("Parameters must be a JSON object");
      const params = { ...paramsRaw } as Record<string, import("@devchestra/core").JsonValue>;
      for (const param of (flags.param as string[] | undefined) ?? []) {
        const at = param.indexOf("=");
        if (at < 1)
          throw new AgentUsageError(
            '--param requires key=value, for example --param topic="ai shoes"',
          );
        const raw = param.slice(at + 1);
        try {
          params[param.slice(0, at)] = JSON.parse(raw);
        } catch {
          params[param.slice(0, at)] = raw;
        }
      }
      const mode = value(flags, "workspace") ?? "project";
      if (!["project", "new-worktree", "existing-worktree"].includes(mode))
        throw new AgentUsageError(
          `Invalid --workspace '${mode}': use project, new-worktree or existing-worktree`,
        );
      if (mode !== "existing-worktree" && value(flags, "worktree-path"))
        throw new AgentUsageError("--worktree-path requires existing-worktree mode");
      const workspace =
        mode === "existing-worktree"
          ? ({ mode, path: required(value(flags, "worktree-path"), "--worktree-path") } as const)
          : mode === "new-worktree"
            ? ({ mode } as const)
            : ({ mode: "project" } as const);
      const key = value(flags, "idempotency-key");
      result = await client.startWorkflowRun(
        p,
        wf.workflow.id,
        { params, etag: value(flags, "if-match") ?? wf.etag, workspace },
        { ...options, ...(key ? { idempotencyKey: key } : {}) },
      );
    } else if (action === "list") {
      const status = value(flags, "status");
      if (status !== undefined && !(RUN_STATUSES as readonly string[]).includes(status))
        throw new AgentUsageError(`--status must be one of: ${RUN_STATUSES.join(", ")}`);
      const archived = value(flags, "archived");
      if (archived !== undefined && archived !== "true" && archived !== "false")
        throw new AgentUsageError("--archived must be true or false");
      const sourceFlag = value(flags, "source");
      if (sourceFlag !== undefined && value(flags, "project") === undefined) {
        throw new AgentUsageError("--source requires --project for run list.");
      }
      const sourceBindingId =
        value(flags, "project") === undefined
          ? undefined
          : await sourceSelector(await pid(), sourceFlag);
      result = await client.listRuns({
        ...page,
        ...(value(flags, "project") ? { project: await pid() } : {}),
        ...(value(flags, "workflow") ? { workflow: value(flags, "workflow") } : {}),
        ...(sourceBindingId === undefined ? {} : { sourceBindingId }),
        ...(value(flags, "status")
          ? { status: value(flags, "status") as import("@devchestra/core").RunStatus }
          : {}),
        ...(value(flags, "archived")
          ? { archived: value(flags, "archived") as "true" | "false" }
          : {}),
      });
    } else if (action === "show" && flags.compact !== true) result = await client.getRun(runId());
    else if (action === "show" || action === "status")
      result = (await fetchRunStatus(client, runId())).status;
    else if (action === "events")
      result = await client.listRunEvents(runId(), {
        ...(numberFlag(flags, "after") === undefined
          ? {}
          : { after: numberFlag(flags, "after") ?? 0 }),
        ...(page.limit === undefined ? {} : { limit: page.limit }),
      });
    else if (action === "context") result = await client.getRunContext(runId(), page);
    else if (action === "archive") result = await client.setRunArchived(runId(), true);
    else if (action === "restore") result = await client.setRunArchived(runId(), false);
    else if (action === "execution") result = await client.getExecution(runId(), path());
    else if (action === "transcript") {
      const tail = numberFlag(flags, "tail");
      if (tail !== undefined && (tail < 1 || tail > 200))
        throw new AgentUsageError("--tail must be between 1 and 200, for example --tail 20");
      if (tail !== undefined && page.cursor !== undefined)
        throw new AgentUsageError(
          "--tail cannot be combined with --cursor. Use --tail first, then --cursor <endCursor> from its response to read only new lines",
        );
      result = await client.getExecutionTranscript(runId(), path(), {
        ...page,
        ...(tail === undefined ? {} : { tail }),
      });
    } else if (action === "output")
      result = await client.getRunOutput(runId(), required(extra, "output ID"));
    else if (action === "children") result = await client.listRunChildren(runId(), page);
    else if (action === "foreach")
      result = await client.listForeachItems(
        runId(),
        required(value(flags, "source"), "--source"),
        page,
      );
    else if (action === "usage") {
      const detail = await client.getRun(runId());
      const executions = [];
      for (const executionPath of Object.keys(detail.view.executions)) {
        const execution = await client.getExecution(runId(), executionPath);
        executions.push({ path: executionPath, usage: execution.usage, scope: "current_attempt" });
      }
      result = {
        runId: runId(),
        budget: detail.view.budget,
        executions,
        note: "Per-execution figures are for the current attempt; missing provider reports are not zero cost.",
      };
    } else if (action === "cancel") result = await client.cancelRun(runId());
    else if (action === "resume") {
      const fence =
        flags["retry-uncertain-shell"] === true
          ? {
              path: path(),
              attempt: numberFlag(flags, "expected-attempt") ?? 0,
              generation: numberFlag(flags, "expected-generation") ?? 0,
              eventId: numberFlag(flags, "expected-event-id") ?? -1,
            }
          : undefined;
      result = await client.resumeRun(
        runId(),
        {},
        fence === undefined ? undefined : { uncertaintyFence: fence },
      );
    } else if (action === "wait") {
      const timeout = numberFlag(flags, "timeout") ?? 60;
      if (timeout < 1 || timeout > 3600)
        throw new AgentUsageError("--timeout must be between 1 and 3600 seconds, for example 60");
      const until = value(flags, "until") ?? "any";
      if (!(WAIT_UNTIL as readonly string[]).includes(until))
        throw new AgentUsageError(`--until must be one of: ${WAIT_UNTIL.join(", ")}`);
      const after = numberFlag(flags, "after");
      const outcome = await waitForRun(client, runId(), {
        timeoutMs: timeout * 1000,
        until: until as WaitUntil,
        ...(after === undefined ? {} : { after }),
      });
      print({ ...outcome.status, timedOut: outcome.timedOut, reasons: outcome.reasons });
      return outcome.exitCode;
    } else if (action === "watch") {
      const after = numberFlag(flags, "after");
      const timeout = numberFlag(flags, "timeout");
      let lastEventId = after;
      const controller = new AbortController();
      const timer =
        timeout === undefined ? undefined : setTimeout(() => controller.abort(), timeout * 1000);
      const until = value(flags, "until") ?? "action";
      if (!["action", "terminal"].includes(until))
        throw new AgentUsageError("--until must be action or terminal");
      try {
        const initial = await client.getRun(runId(), { signal: controller.signal });
        let cursor = after ?? initial.watermark;
        if (after === undefined) lastEventId = initial.watermark;
        if (after === undefined)
          print({
            event: "snapshot",
            data: { runId: runId(), view: initial.view, watermark: initial.watermark },
          });
        else {
          let hasMore = true;
          while (hasMore) {
            const page = await client.listRunEvents(
              runId(),
              {
                after: cursor,
                upTo: initial.watermark,
                limit: 200,
              },
              { signal: controller.signal },
            );
            for (const event of page.events) {
              print({ event: "run", id: event.id, data: event });
              lastEventId = event.id;
            }
            cursor = page.nextAfter;
            hasMore = page.hasMore;
          }
        }
        const shouldStop = (status: string): boolean =>
          stopped(status) &&
          (until === "action" || !["paused", "waiting_approval"].includes(status));
        if (shouldStop(initial.view.status)) {
          print({ event: "state", data: initial.view });
          return exitFor(initial.view.status);
        }
        for await (const message of client.streamRunEvents(
          runId(),
          { after: cursor },
          { signal: controller.signal },
        )) {
          print(message);
          if (message.event === "overflow")
            throw new AgentCommandError(
              "E_STREAM_OVERFLOW",
              "Stream overflow.",
              true,
              { lastEventId: message.data.lastEventId },
              "Reconnect with --after using lastEventId.",
            );
          if (message.event === "run") lastEventId = message.id;
          if (message.event === "run") {
            const detail = await client.getRun(runId(), { signal: controller.signal });
            if (message.id >= detail.watermark && shouldStop(detail.view.status)) {
              print({ event: "state", data: detail.view });
              return exitFor(detail.view.status);
            }
          }
        }
        throw new AgentCommandError(
          "E_STREAM_DISCONNECTED",
          "Run stream disconnected.",
          true,
          { lastEventId },
          "Inspect the run and reconnect with --after using lastEventId.",
        );
      } catch (error) {
        if (error instanceof ApiTransportError)
          throw new AgentCommandError(
            "E_STREAM_DISCONNECTED",
            "Run stream disconnected.",
            true,
            { lastEventId },
            "Inspect the run and reconnect with --after using lastEventId.",
          );
        if (controller.signal.aborted)
          throw new AgentCommandError(
            "E_TIMEOUT",
            "Watch timed out.",
            true,
            { lastEventId },
            "Inspect the run and reconnect with --after using lastEventId.",
          );
        throw error;
      } finally {
        if (timer) clearTimeout(timer);
        controller.abort();
      }
    } else throw new Error(`Unknown run action: ${action}`);
  } else if (group === "approval") {
    if (action === "list")
      result = value(flags, "run")
        ? await client.listRunApprovals(required(value(flags, "run"), "--run"), page)
        : await client.listApprovals({
            ...page,
            ...(value(flags, "project") ? { project: await pid() } : {}),
          });
    else if (action === "show") result = await client.getApproval(runId(), path());
    else if (action === "resolve") {
      const decision = required(value(flags, "decision"), "--decision");
      if (decision !== "approve" && decision !== "reject")
        throw new AgentUsageError("--decision must be approve or reject");
      result = await client.resolveApproval(runId(), path(), {
        decision,
        requestId: required(value(flags, "request-id"), "--request-id"),
        expectedAttempt: numberFlag(flags, "expected-attempt") ?? 0,
        expectedGeneration: numberFlag(flags, "expected-generation") ?? 0,
        ...(value(flags, "note") === undefined
          ? {}
          : { note: required(value(flags, "note"), "--note") }),
      });
    } else throw new Error(`Unknown approval action: ${action}`);
  } else if (group === "trigger") {
    if (action === "list") result = await client.listArmedTriggers();
    else throw new Error(`Unknown trigger action: ${action}`);
  } else if (group === "webhook") {
    const p = await pid();
    const ref = await workflowRef(p, required(id, "workflow ID"), value(flags, "source"));
    const options = sourceOptions(ref.sourceBindingId);
    if (action === "status") result = await client.getWebhookTrigger(p, ref.workflowId, options);
    else if (action === "arm") result = await client.armWebhookTrigger(p, ref.workflowId, options);
    else if (action === "disarm")
      result = await client.disarmWebhookTrigger(p, ref.workflowId, options);
    else if (action === "rotate")
      result = await client.rotateWebhookTrigger(p, ref.workflowId, options);
    else if (action === "refresh")
      result = await client.refreshWebhookTrigger(p, ref.workflowId, options);
    else throw new Error(`Unknown webhook action: ${action}`);
  } else if (group === "poll") {
    const p = await pid();
    const ref = await workflowRef(p, required(id, "workflow ID"), value(flags, "source"));
    const options = sourceOptions(ref.sourceBindingId);
    if (action === "status") result = await client.getPollTrigger(p, ref.workflowId, options);
    else if (action === "arm") {
      const interval = numberFlag(flags, "interval");
      if (interval === undefined) {
        throw new AgentUsageError("--interval is required for poll arm (whole seconds)");
      }
      result = await client.armPollTrigger(
        p,
        ref.workflowId,
        { intervalSeconds: interval },
        options,
      );
    } else if (action === "disarm")
      result = await client.disarmPollTrigger(p, ref.workflowId, options);
    else if (action === "refresh")
      result = await client.refreshPollTrigger(p, ref.workflowId, options);
    else if (action === "probe") result = await client.probePollTrigger(p, ref.workflowId, options);
    else throw new Error(`Unknown poll action: ${action}`);
  } else if (group === "providers") {
    if (action === "list")
      result = {
        clis: await client.listClis(),
        status: await client.listCliStatus(),
        decisions: await client.listDecisionProviders(),
      };
    else if (action === "models")
      result = await client.getCliModels(
        await pid(),
        required(value(flags, "cli"), "--cli") as CatalogCli,
      );
    else if (action === "refresh-models")
      result = await client.refreshCliModels(
        await pid(),
        required(value(flags, "cli"), "--cli") as CatalogCli,
      );
    else if (action === "probe")
      result = await client.probeCli(required(value(flags, "cli"), "--cli") as CatalogCli);
    else if (action === "enable" || action === "disable")
      result = await client.setCliEnabled(required(value(flags, "cli"), "--cli") as CatalogCli, {
        enabled: action === "enable",
      });
    else if (action === "mcp")
      result = await client.getCliMcpServers(
        await pid(),
        required(value(flags, "cli"), "--cli") as CatalogCli,
      );
    else throw new Error(`Unknown providers action: ${action}`);
  } else if (group === "settings") {
    const scope = value(flags, "scope");
    if (action === "show") {
      if (scope === undefined || scope === "effective")
        result = await client.getEffectiveSettings(await pid());
      else if (scope === "project" || scope === "local")
        result = await client.getSettings(await pid(), scope);
      else throw new AgentUsageError("--scope must be effective, local or project");
    } else if (action === "set" || action === "unset") {
      const target = scope ?? "local";
      if (target !== "project" && target !== "local")
        throw new AgentUsageError("--scope must be local or project");
      const tier = required(id, "tier");
      if (!isModelTierId(tier))
        throw new AgentUsageError(`tier must be one of: ${MODEL_TIERS.join(", ")}`);
      const project = await pid();
      const current = await client.getSettings(project, target);
      const models = { ...(current.document.models ?? {}) };
      if (action === "set") {
        const cli = required(extra, "cli");
        if (!isProdCliId(cli))
          throw new AgentUsageError(`cli must be one of: ${PROD_CLIS.join(", ")}`);
        const model = positional[4];
        models[tier] = model === undefined ? { cli } : { cli, model };
      } else delete models[tier];
      result = await client.saveSettings(
        project,
        target,
        { version: 1, ...(Object.keys(models).length === 0 ? {} : { models }) },
        current.etag,
      );
    } else throw new Error(`Unknown settings action: ${action}`);
  } else throw new Error(`Unknown command: ${group}`);
  print(result);
  return 0;
}
