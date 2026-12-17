import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import {
  BUILT_IN_SOURCE_BINDING_ID,
  DevChestraError,
  formatQualifiedWorkflowId,
} from "@devchestra/core";
import { projectIdForPath, WorkflowSourceService } from "@devchestra/server";
import { openStore, type Store } from "@devchestra/store";
import { realRoot } from "@devchestra/workspaces";
import { defaultDataDir } from "./data-dir.js";
import { writeSummary } from "./output.js";

/**
 * Direct (offline) workflow-source registry commands. These consume the
 * server WorkflowSourceService over the local store — the same service the
 * HTTP routes expose — so registration/attachment never execute source code
 * and never require a running server.
 */

const SOURCE_HELP = `Workflow source commands (direct local store, no server required):
  devchestra workflow-source register <path> [--name <name>] [--data-dir <dir>] [--json]
  devchestra workflow-source add <path> [--name <name>] [--data-dir <dir>] [--json]
  devchestra workflow-source list [--data-dir <dir>] [--json]
  devchestra workflow-source show <sourceId|name> [--data-dir <dir>] [--json]
  devchestra workflow-source relink <sourceId|name> <path> [--data-dir <dir>] [--json]
  devchestra workflow-source remove <sourceId|name> [--data-dir <dir>] [--json]
  devchestra project workflow-source attach <sourceId|name> --project <dir> --alias <alias>
      [--edit-mode editable|read-only] [--disabled] [--data-dir <dir>] [--json]
  devchestra project workflow-source register-and-attach <path> --project <dir> --alias <alias>
      [--name <name>] [--edit-mode editable|read-only] [--disabled] [--data-dir <dir>] [--json]
  devchestra project workflow-source show <alias|bindingId> --project <dir> [--data-dir <dir>] [--json]
  devchestra project workflow-source update <alias|bindingId> --project <dir>
      [--alias <alias>] [--edit-mode editable|read-only] [--enabled|--disabled]
      [--default] [--data-dir <dir>] [--json]
  devchestra project workflow-source detach <alias|bindingId> --project <dir> [--data-dir <dir>] [--json]
  devchestra project workflow-source list --project <dir> [--data-dir <dir>] [--json]
  devchestra workflow list --project <dir> [--source <alias>] [--source-binding-id <id>]
      [--data-dir <dir>] [--json]
  devchestra run <alias>:<workflowId> --project <dir> [--workspace ...] [--data-dir <dir>]
`;

interface ParsedSourceArgs {
  positionals: string[];
  dataDir: string;
  json: boolean;
  help: boolean;
  project?: string;
  alias?: string;
  name?: string;
  source?: string;
  sourceBindingId?: string;
  editMode?: "editable" | "read-only";
  enabled?: boolean;
  isDefault?: boolean;
}

function parseSourceArgs(argv: string[]): ParsedSourceArgs {
  const parsed: ParsedSourceArgs = {
    positionals: [],
    dataDir: defaultDataDir(),
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    const take = (flag: string): string => {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new DevChestraError("E_VALIDATION", `${flag} requires a value.`);
      }
      i += 1;
      return value;
    };
    if (arg === "--help" || arg === "-h") parsed.help = true;
    else if (arg === "--data-dir") parsed.dataDir = resolve(take(arg));
    else if (arg === "--json") parsed.json = true;
    else if (arg === "--project") parsed.project = take(arg);
    else if (arg === "--alias") parsed.alias = take(arg);
    else if (arg === "--name") parsed.name = take(arg);
    else if (arg === "--source") parsed.source = take(arg);
    else if (arg === "--source-binding-id" || arg === "--sourceBindingId") {
      parsed.sourceBindingId = take(arg);
    } else if (arg === "--edit-mode" || arg === "--editMode") {
      const value = take(arg);
      if (value !== "editable" && value !== "read-only") {
        throw new DevChestraError("E_VALIDATION", "--edit-mode must be editable or read-only.");
      }
      parsed.editMode = value;
    } else if (arg === "--enabled") parsed.enabled = true;
    else if (arg === "--disabled") parsed.enabled = false;
    else if (arg === "--default") parsed.isDefault = true;
    else if (arg.startsWith("--")) {
      throw new DevChestraError("E_VALIDATION", `Unknown option: ${arg}`);
    } else {
      parsed.positionals.push(arg);
    }
  }
  return parsed;
}

function projectKind(root: string): "git" | "folder" {
  return existsSync(join(root, ".git")) ? "git" : "folder";
}

/** Resolve (and if needed register) the product project for a directory. */
export function ensureCliProject(
  store: Store,
  projectDir: string,
): { id: string; path: string; kind: "git" | "folder"; missing: boolean } {
  const root = realRoot(resolve(projectDir));
  const existing = store.projects.findByPath(root);
  const id = existing?.id ?? projectIdForPath(root);
  const kind = existing?.kind ?? projectKind(root);
  store.projects.ensure({ id, name: basename(root) || "project", path: root, kind });
  return { id, path: root, kind, missing: false };
}

function serviceFor(store: Store, dataDir: string): WorkflowSourceService {
  return new WorkflowSourceService({
    registry: store.workflowSources,
    dataDir,
    onDetachBinding: ({ binding }) => {
      // Keep offline CLI detach at parity with the server composition:
      // disarm both trigger kinds and release their bundle retentions before
      // the binding commits detached. Store detach also repeats the cleanup
      // atomically in its own transaction.
      store.webhooks.disarmForBinding(binding.projectId, binding.id);
      store.pollTriggers.disarmForBinding(binding.projectId, binding.id);
    },
  });
}

function resolveSourceId(service: WorkflowSourceService, ref: string): string {
  const direct = service.listSources().find((view) => view.source.id === ref);
  if (direct !== undefined) return direct.source.id;
  const byName = service.listSources().filter((view) => view.source.name === ref);
  if (byName.length === 1) return (byName[0] as (typeof byName)[number]).source.id;
  if (byName.length > 1) {
    throw new DevChestraError(
      "E_CONFLICT",
      `Workflow source name '${ref}' is ambiguous; use its id.`,
    );
  }
  throw new DevChestraError("E_NOT_FOUND", `Workflow source '${ref}' was not found.`);
}

function resolveActiveBinding(store: Store, projectId: string, ref: string) {
  const byId = store.workflowSources.getActiveBinding(projectId, ref);
  if (byId !== null) return byId;
  const byAlias = store.workflowSources.getBindingByAlias(projectId, ref);
  if (byAlias !== null) return byAlias;
  throw new DevChestraError(
    "E_NOT_FOUND",
    `No active workflow-source binding '${ref}' for this project.`,
  );
}

function listWorkflowIdsInDir(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const ids = readdirSync(dir)
    .filter((name) => /^[a-z0-9-]{1,64}\.json$/u.test(name))
    .map((name) => name.slice(0, -".json".length))
    .sort();
  return ids;
}

function emit(summary: Record<string, unknown>, json: boolean): void {
  if (json) {
    writeSummary(summary, true);
    return;
  }
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
}

function sourceSummary(view: {
  source: { id: string; name: string | null; canonicalRoot: string; kind: string };
  health: string;
  missing: boolean;
  workflowsDir: string;
  manifest: unknown;
}): Record<string, unknown> {
  return {
    source: view.source,
    health: view.health,
    missing: view.missing,
    workflowsDir: view.workflowsDir,
    manifest: view.manifest,
  };
}

export async function executeWorkflowSourceCommands(argv: string[]): Promise<number> {
  const parsed = parseSourceArgs(argv.slice(2));
  if (parsed.help) {
    process.stdout.write(SOURCE_HELP);
    return 0;
  }
  const store = openStore({ file: join(parsed.dataDir, "devchestra.db") });
  try {
    const service = serviceFor(store, parsed.dataDir);
    const [group, sub, arg1, arg2] = parsed.positionals as [
      string | undefined,
      string | undefined,
      string | undefined,
      string | undefined,
    ];

    if (group === "workflow-source" && (sub === "register" || sub === "add")) {
      if (arg1 === undefined) {
        throw new DevChestraError("E_VALIDATION", "register requires a source path.");
      }
      const view = service.registerLocalSource({
        path: arg1,
        ...(parsed.name === undefined ? {} : { name: parsed.name }),
      });
      emit(sourceSummary(view), parsed.json);
      return 0;
    }

    if (group === "workflow-source" && sub === "list") {
      const items = service.listSources().map(sourceSummary);
      emit({ items }, parsed.json);
      return 0;
    }

    if (group === "workflow-source" && sub === "show") {
      if (arg1 === undefined) {
        throw new DevChestraError("E_VALIDATION", "show requires <sourceId|name>.");
      }
      const view = service.getSource(resolveSourceId(service, arg1));
      emit(sourceSummary(view), parsed.json);
      return 0;
    }

    if (group === "workflow-source" && sub === "relink") {
      if (arg1 === undefined || arg2 === undefined) {
        throw new DevChestraError("E_VALIDATION", "relink requires <sourceId|name> <path>.");
      }
      const sourceId = resolveSourceId(service, arg1);
      const view = service.relinkSource(sourceId, arg2);
      emit(sourceSummary(view), parsed.json);
      return 0;
    }

    if (group === "workflow-source" && sub === "remove") {
      if (arg1 === undefined) {
        throw new DevChestraError("E_VALIDATION", "remove requires <sourceId|name>.");
      }
      const sourceId = resolveSourceId(service, arg1);
      service.removeSource(sourceId);
      emit({ removed: true, sourceId }, parsed.json);
      return 0;
    }

    if (group === "project" && sub === "workflow-source" && arg1 === "attach") {
      if (arg2 === undefined) {
        throw new DevChestraError("E_VALIDATION", "attach requires <sourceId|name>.");
      }
      if (parsed.project === undefined) {
        throw new DevChestraError("E_VALIDATION", "attach requires --project <dir>.");
      }
      if (parsed.alias === undefined) {
        throw new DevChestraError("E_VALIDATION", "attach requires --alias <alias>.");
      }
      const project = ensureCliProject(store, parsed.project);
      const sourceId = resolveSourceId(service, arg2);
      const binding = service.attachToProject(project, {
        sourceId,
        alias: parsed.alias,
        ...(parsed.editMode === undefined ? {} : { editMode: parsed.editMode }),
        ...(parsed.enabled === undefined ? {} : { enabled: parsed.enabled }),
      });
      emit({ binding }, parsed.json);
      return 0;
    }

    if (group === "project" && sub === "workflow-source" && arg1 === "register-and-attach") {
      if (arg2 === undefined) {
        throw new DevChestraError("E_VALIDATION", "register-and-attach requires a source path.");
      }
      if (parsed.project === undefined) {
        throw new DevChestraError("E_VALIDATION", "register-and-attach requires --project <dir>.");
      }
      if (parsed.alias === undefined) {
        throw new DevChestraError("E_VALIDATION", "register-and-attach requires --alias <alias>.");
      }
      const project = ensureCliProject(store, parsed.project);
      const result = service.registerAndAttachToProject(project, {
        path: arg2,
        ...(parsed.name === undefined ? {} : { name: parsed.name }),
        alias: parsed.alias,
        ...(parsed.editMode === undefined ? {} : { editMode: parsed.editMode }),
        ...(parsed.enabled === undefined ? {} : { enabled: parsed.enabled }),
      });
      emit({ source: sourceSummary(result.source), binding: result.binding }, parsed.json);
      return 0;
    }

    if (group === "project" && sub === "workflow-source" && arg1 === "update") {
      if (arg2 === undefined) {
        throw new DevChestraError("E_VALIDATION", "update requires <alias|bindingId>.");
      }
      if (parsed.project === undefined) {
        throw new DevChestraError("E_VALIDATION", "update requires --project <dir>.");
      }
      const project = ensureCliProject(store, parsed.project);
      const binding = resolveActiveBinding(store, project.id, arg2);
      const patch = {
        ...(parsed.alias === undefined ? {} : { alias: parsed.alias }),
        ...(parsed.enabled === undefined ? {} : { enabled: parsed.enabled }),
        ...(parsed.editMode === undefined ? {} : { editMode: parsed.editMode }),
        ...(parsed.isDefault === undefined ? {} : { isDefault: parsed.isDefault }),
      };
      if (Object.keys(patch).length === 0) {
        throw new DevChestraError(
          "E_VALIDATION",
          "update requires at least one of --alias, --enabled/--disabled, --edit-mode or --default.",
        );
      }
      const updated = service.updateBinding(project.id, binding.id, patch);
      emit({ binding: updated }, parsed.json);
      return 0;
    }

    if (group === "project" && sub === "workflow-source" && arg1 === "detach") {
      if (arg2 === undefined) {
        throw new DevChestraError("E_VALIDATION", "detach requires <alias|bindingId>.");
      }
      if (parsed.project === undefined) {
        throw new DevChestraError("E_VALIDATION", "detach requires --project <dir>.");
      }
      const project = ensureCliProject(store, parsed.project);
      const binding = resolveActiveBinding(store, project.id, arg2);
      const detached = await service.detachFromProject(project, binding.id);
      emit({ binding: detached }, parsed.json);
      return 0;
    }

    if (group === "project" && sub === "workflow-source" && arg1 === "show") {
      if (arg2 === undefined) {
        throw new DevChestraError("E_VALIDATION", "show requires <alias|bindingId>.");
      }
      if (parsed.project === undefined) {
        throw new DevChestraError("E_VALIDATION", "show requires --project <dir>.");
      }
      const project = ensureCliProject(store, parsed.project);
      const binding = resolveActiveBinding(store, project.id, arg2);
      emit({ binding }, parsed.json);
      return 0;
    }

    if (group === "project" && sub === "workflow-source" && arg1 === "list") {
      if (parsed.project === undefined) {
        throw new DevChestraError("E_VALIDATION", "list requires --project <dir>.");
      }
      const project = ensureCliProject(store, parsed.project);
      const bindings = service.listBindings(project.id);
      emit(
        {
          items: bindings.map((binding) => ({
            bindingId: binding.id,
            sourceId: binding.sourceId,
            kind: binding.kind,
            alias: binding.alias,
            enabled: binding.enabled,
            editMode: binding.editMode,
            isDefault: binding.isDefault,
            layoutRevision: binding.layoutRevision,
          })),
        },
        parsed.json,
      );
      return 0;
    }

    if (group === "workflow" && sub === "list") {
      if (parsed.project === undefined) {
        throw new DevChestraError("E_VALIDATION", "workflow list requires --project <dir>.");
      }
      const project = ensureCliProject(store, parsed.project);
      const resolved =
        parsed.sourceBindingId !== undefined
          ? service.resolve(project, parsed.sourceBindingId)
          : parsed.source !== undefined
            ? /^wfsb_/u.test(parsed.source) || parsed.source === BUILT_IN_SOURCE_BINDING_ID
              ? service.resolve(project, parsed.source)
              : service.resolveByAlias(project, parsed.source)
            : service.resolve(project);
      const ids = listWorkflowIdsInDir(resolved.workflowsDir);
      const items = ids.map((workflowId) => ({
        workflowId,
        sourceBindingId: resolved.bindingId ?? BUILT_IN_SOURCE_BINDING_ID,
        sourceId: resolved.sourceId,
        alias: resolved.alias,
        editMode: resolved.editMode,
        sourceKind: resolved.kind,
        ...(resolved.alias === null
          ? {}
          : { qualifiedId: formatQualifiedWorkflowId(resolved.alias, workflowId) }),
      }));
      emit(
        {
          sourceBindingId: resolved.bindingId,
          sourceId: resolved.sourceId,
          alias: resolved.alias,
          sourceKind: resolved.kind,
          editMode: resolved.editMode,
          items,
        },
        parsed.json,
      );
      return 0;
    }

    throw new DevChestraError(
      "E_VALIDATION",
      "Unknown workflow-source command. Run `devchestra workflow-source --help` for usage.",
    );
  } finally {
    store.close();
  }
}

/** True when statSync on a path proves it is an existing directory. */
export function isDirectoryPath(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}
