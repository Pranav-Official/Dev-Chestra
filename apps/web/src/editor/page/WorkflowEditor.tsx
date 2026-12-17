import type { ProjectView } from "@devchestra/api";
import { isApiError } from "@devchestra/api";
import type { Issue, WorkflowNode } from "@devchestra/schema";
import { AlertTriangle, Info, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useBlocker, useNavigate } from "react-router-dom";
import { useStore } from "zustand";
import { isExternalSource, useProjectWorkflowSources } from "../../api/workflowSources.js";
import {
  type CommandPaletteAction,
  useCommandPaletteStore,
} from "../../shell/commandPaletteStore.js";
import { Topbar } from "../../shell/Topbar.js";
import { ProviderStateProvider } from "../../ui/providerState.js";
import {
  currentEtagFrom,
  describeWorkflowError,
  isConflictError,
  workflowApi,
} from "../api/workflowApi.js";
import { isDirty, WorkflowAutosave } from "../autosave.js";
import { EditorCanvas, NodePalette } from "../canvas/index.js";
import { ConfirmDialog } from "../controls/ConfirmDialog.js";
import { RunDialog, type RunPreparation } from "../controls/RunDialog.js";
import { Inspector } from "../inspector/index.js";
import { useAvailableClis } from "../inspector/model/useAvailableClis.js";
import type { BufferValidity } from "../inspector/types.js";
import { createEditorModel } from "../model/index.js";
import type { CommandOutcome, LayoutDirection } from "../model/types.js";
import { PollTriggerControl } from "../poll/PollTriggerControl.js";
import { PROBE_NAME_DEFAULT } from "../poll/probe.js";
import { downloadWorkflowJson } from "../utils/exportWorkflow.js";
import { WebhookTriggerControl } from "../webhook/WebhookTriggerControl.js";
import { EditorHeader } from "./EditorHeader.js";
import { useEditorValidation } from "./useEditorValidation.js";

const ADDABLE_NODE_COMMANDS: readonly { type: string; label: string; description: string }[] = [
  { type: "start", label: "Add Start node", description: "Workflow entry point and inputs" },
  { type: "agent", label: "Add Agent node", description: "Run an AI coding agent step" },
  { type: "shell", label: "Add Shell node", description: "Execute a shell command" },
  { type: "gate", label: "Add Gate node", description: "Route execution by expression" },
  { type: "join", label: "Add Join node", description: "Merge parallel or alternate branches" },
  { type: "approval", label: "Add Approval node", description: "Pause for human review" },
  { type: "decision", label: "Add Decision node", description: "Route using a decision model" },
  { type: "loop", label: "Add Loop node", description: "Repeat steps until a condition holds" },
  { type: "foreach", label: "Add For each node", description: "Process each item in a collection" },
  { type: "workflow", label: "Add Workflow node", description: "Run a reusable child workflow" },
  { type: "end", label: "Add End node", description: "Finish the workflow run" },
];

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return (
    tag === "INPUT" ||
    tag === "TEXTAREA" ||
    tag === "SELECT" ||
    target.isContentEditable ||
    target.closest("[contenteditable='true']") !== null
  );
}

type ConflictAction = "reload" | "overwrite";

export function WorkflowEditor({
  project,
  workflowId,
  document,
  sourceBindingId,
  onReloaded,
}: {
  project: ProjectView;
  workflowId: string;
  document: import("../api/workflowApi.js").WorkflowDocument;
  /** Explicit external source selector from the route; omitted = built-in source. */
  sourceBindingId?: string | undefined;
  onReloaded: (document: import("../api/workflowApi.js").WorkflowDocument) => void;
}) {
  const pid = project.id;
  const externalSource = isExternalSource(document) || sourceBindingId !== undefined;
  const sourcesQuery = useProjectWorkflowSources(pid, externalSource);
  const binding = sourcesQuery.data?.items.find(
    (item) =>
      item.bindingId === (document.sourceBindingId ?? sourceBindingId) &&
      (document.sourceBindingId ?? sourceBindingId) !== null,
  );
  const sourceDisabled = externalSource && binding !== undefined && !binding.enabled;
  const readOnlySource =
    document.editMode === "read-only" || binding?.editMode === "read-only" || sourceDisabled;
  const effectiveSourceAlias =
    document.sourceAlias ?? binding?.alias ?? (externalSource ? (sourceBindingId ?? null) : null);
  const sourceDestination =
    document.sourceKind === "local-checkout" || externalSource
      ? {
          label: effectiveSourceAlias ?? "External source",
          kind: "local-checkout" as const,
          relativeFile: document.relativeFile,
          readOnly: document.editMode === "read-only" || binding?.editMode === "read-only",
          ...(sourceDisabled ? { disabled: true } : {}),
        }
      : {
          label: "Project",
          kind: "builtin" as const,
          relativeFile: document.relativeFile,
          readOnly: false,
        };
  const navigate = useNavigate();
  const [model] = useState(() => createEditorModel(document.workflow));
  const file = useStore(model, (state) => state.file);
  const selection = useStore(model, (state) => state.selection);
  const revision = useStore(model, (state) => state.revision);
  const canUndo = useStore(model, (state) => state.past.length > 0);
  const canRedo = useStore(model, (state) => state.future.length > 0);

  const [controller] = useState(() => {
    const autosave = new WorkflowAutosave({
      docId: `${pid}/${sourceBindingId ?? "builtin"}/${workflowId}`,
      contentDebounceMs: 600,
      layoutDebounceMs: 5_000,
      save: async (request) => {
        try {
          const saveInput = {
            workflow: request.workflow,
            baseEtag: request.baseEtag,
            signal: request.signal,
            ...(sourceBindingId === undefined ? {} : { sourceBindingId }),
          };
          const saved = await workflowApi.save(pid, workflowId, saveInput);
          return { ok: true, etag: saved.etag, validation: saved.validation };
        } catch (error) {
          if (isConflictError(error)) {
            return {
              ok: false,
              kind: "conflict",
              message: describeWorkflowError(error),
              currentEtag: currentEtagFrom(error),
            };
          }
          return {
            ok: false,
            kind: "error",
            message: describeWorkflowError(error),
            code: isApiError(error) ? error.code : null,
          };
        }
      },
    });
    autosave.reset({ workflow: document.workflow, etag: document.etag });
    return autosave;
  });
  const autosave = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );

  const [buffer, setBuffer] = useState<BufferValidity>({ valid: true });
  const [notice, setNotice] = useState<string | null>(null);
  const [issuesOpen, setIssuesOpen] = useState(false);
  const [layoutDirection, setLayoutDirection] = useState<LayoutDirection>("LR");
  const [fitViewTrigger, setFitViewTrigger] = useState(0);
  const [loopBodyOpenRequest, setLoopBodyOpenRequest] = useState<string | null>(null);
  const clearLoopBodyOpenRequest = useCallback(() => setLoopBodyOpenRequest(null), []);
  const [runOpen, setRunOpen] = useState(false);
  const [conflictAction, setConflictAction] = useState<ConflictAction | null>(null);
  const [conflictBusy, setConflictBusy] = useState(false);
  const [conflictError, setConflictError] = useState<string | null>(null);
  const lastAck = useRef(0);
  const { clis } = useAvailableClis();
  const providerState = useMemo(
    () => ({ isDisabled: (cli: string) => clis.some((item) => item.id === cli && !item.enabled) }),
    [clis],
  );
  const disabledClis = useMemo(
    () => clis.filter((item) => !item.enabled).map((item) => item.id),
    [clis],
  );
  const validation = useEditorValidation(file, revision, disabledClis);

  useEffect(() => {
    controller.activate();
    return () => controller.dispose();
  }, [controller]);

  useEffect(() => {
    if (autosave.savedRevision > lastAck.current) {
      lastAck.current = autosave.savedRevision;
      model.getState().markSaved(autosave.savedRevision);
    }
  }, [autosave.savedRevision, model]);

  const selectedNodeId = selection?.kind === "node" ? selection.nodeId : null;
  const lastSession = useRef("");
  useEffect(() => {
    const session = `${file.id}:${selectedNodeId ?? "none"}`;
    if (lastSession.current === session) return;
    lastSession.current = session;
    setBuffer({ valid: true });
    controller.setBlocked(false);
  }, [file.id, selectedNodeId, controller]);

  const commit = useCallback(
    (outcome: CommandOutcome) => {
      if (readOnlySource) return;
      if (!outcome.ok) {
        setNotice(outcome.error);
        return;
      }
      if (outcome.change !== null) controller.change(outcome.state.file, outcome.change);
    },
    [controller, readOnlySource],
  );

  const changeRouting = useCallback(
    (nodeId: string, patch: Partial<WorkflowNode>, removeEdgeIds: readonly string[]) => {
      commit(model.getState().updateRouting(nodeId, patch, removeEdgeIds));
    },
    [commit, model],
  );

  const undo = useCallback(() => {
    commit(model.getState().undo());
  }, [commit, model]);
  const redo = useCallback(() => {
    commit(model.getState().redo());
  }, [commit, model]);

  const handleAutoLayout = useCallback(
    (direction: LayoutDirection) => {
      setLayoutDirection(direction);
      if (readOnlySource) return;
      commit(model.getState().autoLayout(direction));
      setFitViewTrigger((count) => count + 1);
    },
    [commit, model, readOnlySource],
  );

  const handleExport = useCallback(() => {
    downloadWorkflowJson(model.getFile());
  }, [model]);

  const onBufferValidityChange = useCallback(
    (state: BufferValidity) => {
      setBuffer(state);
      controller.setBlocked(!state.valid, state.reason);
    },
    [controller],
  );

  const dirty = isDirty(autosave) || buffer.valid === false;
  const blocker = useBlocker(dirty);

  useEffect(() => {
    if (!dirty) return;
    const handler = (event: BeforeUnloadEvent): void => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [dirty]);

  const save = useCallback(async (): Promise<boolean> => {
    if (readOnlySource) return false;
    const ok = await controller.saveNow();
    if (ok) {
      lastAck.current = controller.getSnapshot().savedRevision;
      model.getState().markSaved(controller.getSnapshot().savedRevision);
    }
    return ok;
  }, [controller, model, readOnlySource]);

  // Global Shift+L shortcut for one-click auto-layout when not typing in a field.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (!event.shiftKey || event.key.toLowerCase() !== "l") return;
      if (isEditableElement(event.target)) return;
      if (useCommandPaletteStore.getState().open) return;
      if (model.getFile().graph.nodes.length === 0) return;
      event.preventDefault();
      handleAutoLayout(layoutDirection);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleAutoLayout, layoutDirection, model]);

  // Register contextual editor actions in the global Command Palette.
  const hasStartNode = file.graph.nodes.some((item) => item.type === "start");
  const hasNodes = file.graph.nodes.length > 0;
  const runDisabledForPalette =
    buffer.valid === false ||
    !validation.current ||
    validation.report?.ok === false ||
    autosave.status === "conflict";
  const saveDisabledForPalette =
    autosave.status === "saving" ||
    autosave.status === "blocked" ||
    autosave.status === "conflict" ||
    autosave.status === "loading";

  useEffect(() => {
    const editorActions: CommandPaletteAction[] = [
      {
        id: "editor:tidy-layout-lr",
        group: "Editor",
        label: "Tidy layout (Left → Right)",
        description: "Auto-arrange nodes horizontally and fit view",
        keywords: ["layout", "auto", "tidy", "arrange", "horizontal", "lr"],
        shortcut: "Shift+L",
        icon: "layout",
        disabled: !hasNodes,
        run: () => handleAutoLayout("LR"),
      },
      {
        id: "editor:tidy-layout-tb",
        group: "Editor",
        label: "Tidy layout (Top → Bottom)",
        description: "Auto-arrange nodes vertically and fit view",
        keywords: ["layout", "auto", "tidy", "arrange", "vertical", "tb"],
        icon: "layout",
        disabled: !hasNodes,
        run: () => handleAutoLayout("TB"),
      },
      {
        id: "editor:save",
        group: "Editor",
        label: "Save workflow",
        description: "Write the current workflow draft to disk",
        keywords: ["save", "persist"],
        icon: "save",
        disabled: saveDisabledForPalette,
        run: () => void save(),
      },
      {
        id: "editor:run",
        group: "Editor",
        label: "Run workflow",
        description: "Review inputs and start a workflow run",
        keywords: ["run", "execute", "start"],
        icon: "play",
        disabled: runDisabledForPalette,
        run: () => setRunOpen(true),
      },
      {
        id: "editor:export-json",
        group: "Editor",
        label: "Export workflow JSON",
        description: `Download ${file.id}.json`,
        keywords: ["export", "download", "json"],
        icon: "download",
        run: handleExport,
      },
      {
        id: "editor:toggle-issues",
        group: "Editor",
        label: issuesOpen ? "Hide validation issues" : "Show validation issues",
        description: "Toggle the validation issue list in the editor header",
        keywords: ["validation", "issues", "errors", "warnings"],
        icon: "alert",
        run: () => setIssuesOpen((open) => !open),
      },
      ...ADDABLE_NODE_COMMANDS.filter((item) => item.type !== "start" || !hasStartNode).map(
        (item): CommandPaletteAction => ({
          id: `editor:add-${item.type}`,
          group: "Add Node",
          label: item.label,
          description: item.description,
          keywords: ["add", "node", item.type],
          icon: "plus",
          run: () => commit(model.getState().addNode(item.type)),
        }),
      ),
    ];
    useCommandPaletteStore.getState().setContextualActions(editorActions);
  }, [
    commit,
    file.id,
    handleAutoLayout,
    handleExport,
    hasNodes,
    hasStartNode,
    issuesOpen,
    model,
    runDisabledForPalette,
    save,
    saveDisabledForPalette,
  ]);

  useEffect(() => {
    return () => {
      useCommandPaletteStore.getState().clearContextualActions();
    };
  }, []);

  const prepareRun = useCallback(async (): Promise<RunPreparation> => {
    if (buffer.valid === false) {
      return { ok: false, message: buffer.reason ?? "Fix the invalid form buffer before running." };
    }
    if (!readOnlySource) {
      const saved = await save();
      if (!saved) {
        const snapshot = controller.getSnapshot();
        return {
          ok: false,
          message:
            snapshot.error ??
            "The workflow could not be saved. Resolve the save error or conflict before running.",
        };
      }
    }
    const snapshot = controller.getSnapshot();
    if (snapshot.etag === null)
      return { ok: false, message: "The workflow has no saved revision." };
    try {
      const report =
        sourceBindingId === undefined
          ? await workflowApi.validate(pid, workflowId, model.getFile())
          : await workflowApi.validate(pid, workflowId, model.getFile(), { sourceBindingId });
      if (!report.ok) {
        return {
          ok: false,
          message: `Server validation failed: ${report.errors[0]?.message ?? "unknown error"}`,
        };
      }
    } catch (error) {
      return { ok: false, message: describeWorkflowError(error) };
    }
    return { ok: true, etag: snapshot.etag };
  }, [buffer, controller, model, pid, readOnlySource, save, sourceBindingId, workflowId]);

  const reloadFromServer = async (): Promise<void> => {
    setConflictBusy(true);
    setConflictError(null);
    try {
      const fresh =
        sourceBindingId === undefined
          ? await workflowApi.get(pid, workflowId)
          : await workflowApi.get(pid, workflowId, { sourceBindingId });
      setConflictAction(null);
      onReloaded(fresh);
    } catch (error) {
      setConflictError(describeWorkflowError(error));
    } finally {
      setConflictBusy(false);
    }
  };

  const overwriteServer = async (): Promise<void> => {
    setConflictBusy(true);
    setConflictError(null);
    try {
      const fresh =
        sourceBindingId === undefined
          ? await workflowApi.get(pid, workflowId)
          : await workflowApi.get(pid, workflowId, { sourceBindingId });
      controller.setBaseEtag(fresh.etag);
      const ok = await save();
      if (ok) {
        setConflictAction(null);
        setNotice("Overwrote the file with this editor's saved revision.");
      } else {
        const snapshot = controller.getSnapshot();
        setConflictError(
          snapshot.status === "conflict"
            ? "The file changed again while overwriting. Re-read it before trying once more."
            : (snapshot.error ?? "The overwrite failed."),
        );
      }
    } catch (error) {
      setConflictError(describeWorkflowError(error));
    } finally {
      setConflictBusy(false);
    }
  };

  const node =
    selectedNodeId === null
      ? null
      : (file.graph.nodes.find((item) => item.id === selectedNodeId) ?? null);
  // Derived probe selection: `${startId}::probe` edits start.polling.probe with
  // the normal Agent/Shell forms. The probe never enters the saved graph.
  const probeSelection =
    node === null && selectedNodeId !== null && selectedNodeId.endsWith("::probe")
      ? (() => {
          const startId = selectedNodeId.slice(0, -"::probe".length);
          const start = file.graph.nodes.find((item) => item.id === startId);
          if (start === undefined || start.type !== "start" || start.polling?.enabled !== true) {
            return null;
          }
          const probe = start.polling.probe;
          const synthetic =
            probe.type === "agent"
              ? {
                  id: "probe",
                  type: "agent",
                  name: probe.name ?? PROBE_NAME_DEFAULT,
                  ...(probe.cli === undefined ? {} : { cli: probe.cli }),
                  ...(probe.tier === undefined ? {} : { tier: probe.tier }),
                  ...(probe.model === undefined ? {} : { model: probe.model }),
                  ...(probe.prompt === undefined ? {} : { prompt: probe.prompt }),
                  permissions: probe.permissions ?? { network: true, write: [], shell: true },
                  ...(probe.mcpServers === undefined ? {} : { mcpServers: probe.mcpServers }),
                  ...(probe.limits === undefined ? {} : { limits: probe.limits }),
                  ...(probe.cliOptions === undefined ? {} : { cliOptions: probe.cliOptions }),
                  ...(probe.env === undefined ? {} : { env: probe.env }),
                  ...(probe.supervise === undefined ? {} : { supervise: probe.supervise }),
                  ...(probe.ui === undefined ? {} : { ui: probe.ui }),
                  output: { type: "object", additionalProperties: true },
                }
              : {
                  id: "probe",
                  type: "shell",
                  name: probe.name ?? PROBE_NAME_DEFAULT,
                  command: probe.command,
                  ...(probe.timeoutMin === undefined ? {} : { timeoutMin: probe.timeoutMin }),
                  ...(probe.env === undefined ? {} : { env: probe.env }),
                  ...(probe.supervise === undefined ? {} : { supervise: probe.supervise }),
                  ...(probe.ui === undefined ? {} : { ui: probe.ui }),
                };
          return { startId, start, probe, synthetic: synthetic as WorkflowNode };
        })()
      : null;
  const activeNode = probeSelection?.synthetic ?? node;
  const issues: readonly Issue[] = validation.report
    ? [...validation.report.errors, ...validation.report.warnings]
    : [];
  const inspectorIssues: readonly Issue[] =
    probeSelection === null
      ? issues
      : issues
          .filter((issue) => {
            if (issue.nodeId !== probeSelection.startId) return false;
            if (issue.code === "E_POLL_PROBE") return true;
            const pointer = issue.pointer;
            return typeof pointer === "string" && pointer.includes("/polling/probe");
          })
          .map((issue) => ({ ...issue, nodeId: "probe" }));
  // Arming reads the saved file, so it waits for a clean save; the server still validates.
  const armBlockedReason = isDirty(autosave)
    ? "Save your changes first. Arming uses the saved file."
    : buffer.valid === false
      ? "Fix the invalid form first, then save."
      : validation.report?.ok === false
        ? "Fix the validation errors first, then save."
        : null;
  // The polling control only mounts while the start node declares polling.
  // Arming is blocked while edits are unsaved, so the live probe type matches
  // the saved one whenever arming is allowed.
  const startNode = file.graph.nodes.find((node) => node.type === "start");
  const pollProbeType =
    startNode !== undefined && startNode.type === "start" && startNode.polling?.enabled === true
      ? startNode.polling.probe.type
      : null;
  const pollingDeclared = pollProbeType !== null;

  return (
    <div className="editor-page" data-testid="editor-page" data-workflow-id={workflowId}>
      <Topbar
        crumbs={[
          { label: "Projects", to: "/" },
          { label: project.name, to: `/p/${pid}/workflows` },
          { label: file.name.trim() === "" ? workflowId : file.name },
        ]}
        actions={
          <button
            type="button"
            className="btn sm ghost"
            onClick={() => navigate(`/p/${pid}/workflows`)}
          >
            All workflows
          </button>
        }
      />
      <EditorHeader
        file={file}
        autosave={autosave}
        validation={validation}
        buffer={buffer}
        canUndo={canUndo}
        canRedo={canRedo}
        issuesOpen={issuesOpen}
        onToggleIssues={() => setIssuesOpen((open) => !open)}
        onChangeMeta={(patch) => commit(model.getState().apply({ kind: "updateWorkflow", patch }))}
        onUndo={undo}
        onRedo={redo}
        onSave={() => void save()}
        onRun={() => setRunOpen(true)}
        onAutoLayout={handleAutoLayout}
        layoutDirection={layoutDirection}
        onChangeLayoutDirection={setLayoutDirection}
        onExport={handleExport}
        readOnly={readOnlySource}
        runBlockedReason={
          sourceDisabled
            ? "This workflow source binding is disabled. Enable it in project settings before running."
            : null
        }
        saveDestination={sourceDestination}
        webhook={
          <WebhookTriggerControl
            projectId={pid}
            workflowId={workflowId}
            savedRevision={autosave.savedRevision}
            armBlockedReason={
              sourceDisabled
                ? "Enable this workflow source binding in project settings before arming."
                : armBlockedReason
            }
            {...(externalSource && sourceBindingId !== undefined ? { sourceBindingId } : {})}
          />
        }
        poll={
          pollingDeclared && pollProbeType !== null ? (
            <PollTriggerControl
              projectId={pid}
              workflowId={workflowId}
              savedRevision={autosave.savedRevision}
              armBlockedReason={
                sourceDisabled
                  ? "Enable this workflow source binding in project settings before arming."
                  : armBlockedReason
              }
              probeType={pollProbeType}
              {...(externalSource && sourceBindingId !== undefined ? { sourceBindingId } : {})}
            />
          ) : undefined
        }
      />

      {autosave.status === "conflict" ? (
        <div className="banner amber" role="alert" data-testid="conflict-banner">
          <AlertTriangle size={16} aria-hidden="true" />
          <span>
            <b>This workflow changed on disk.</b> Autosave and running are stopped. Reload the
            server version, or overwrite it with your local revision.
          </span>
          <span className="sp" />
          <button
            type="button"
            className="btn sm"
            onClick={() => {
              setConflictError(null);
              setConflictAction("reload");
            }}
          >
            <RefreshCw size={13} aria-hidden="true" />
            Reload from server
          </button>
          <button
            type="button"
            className="btn sm"
            onClick={() => {
              setConflictError(null);
              setConflictAction("overwrite");
            }}
          >
            Overwrite file
          </button>
        </div>
      ) : null}
      {autosave.status === "error" ? (
        <div className="banner red" role="alert">
          <AlertTriangle size={16} aria-hidden="true" />
          <span>{autosave.error ?? "Saving failed."} Your edits are still in the editor.</span>
          <span className="sp" />
          <button type="button" className="btn sm" onClick={() => void save()}>
            Retry save
          </button>
        </div>
      ) : null}
      {notice === null ? null : (
        <div className="banner blue" role="status">
          <Info size={16} aria-hidden="true" />
          <span>{notice}</span>
          <span className="sp" />
          <button type="button" className="btn sm ghost" onClick={() => setNotice(null)}>
            Dismiss
          </button>
        </div>
      )}

      {readOnlySource ? (
        <div className="banner amber" role="status" data-testid="readonly-source-banner">
          <AlertTriangle size={16} aria-hidden="true" />
          <span>
            <b>This workflow source is read-only.</b>{" "}
            {sourceDisabled
              ? "Its binding is disabled for this project; enable it in Settings to save or run."
              : "Editing and saving are disabled. You can still inspect and run the saved workflow."}
          </span>
        </div>
      ) : null}
      <div className="editor-workspace">
        <ProviderStateProvider value={providerState}>
          <div className="editor-canvas-host">
            {readOnlySource ? null : (
              <NodePalette file={file} onAdd={(type) => commit(model.getState().addNode(type))} />
            )}
            <EditorCanvas
              onLoopOpen={setLoopBodyOpenRequest}
              file={file}
              selection={selection}
              issues={issues}
              readOnly={readOnlySource}
              onSelectionChange={(next) => model.getState().select(next)}
              onChange={(next, change) => {
                const before = model.getState().revision;
                const outcome = model.getState().applyDocumentChange(next, change);
                if (!outcome.ok) {
                  setNotice(outcome.error);
                  return;
                }
                if (outcome.change !== null && outcome.state.revision !== before) {
                  controller.change(outcome.state.file, outcome.change);
                }
              }}
              onConnectionRejected={(message) => setNotice(message)}
              onUndo={undo}
              onRedo={redo}
              fitViewTrigger={fitViewTrigger}
            />
          </div>
          {(() => {
            const inspector = (
              <Inspector
                loopBodyOpenRequested={
                  probeSelection !== null
                    ? false
                    : (node?.type === "loop" || node?.type === "foreach") &&
                      loopBodyOpenRequest === node.id
                }
                onLoopBodyOpenHandled={clearLoopBodyOpenRequest}
                node={activeNode}
                projectId={pid}
                issues={inspectorIssues}
                graph={file.graph}
                edges={file.graph.edges}
                probeMode={probeSelection !== null}
                onSelectProbe={(probeNodeId) =>
                  model.getState().select({ kind: "node", nodeId: probeNodeId })
                }
                onPatch={(nodeId, patch) => {
                  if (probeSelection !== null) {
                    const current = probeSelection.probe;
                    const record = { ...(patch as Record<string, unknown>) };
                    delete record.id;
                    delete record.type;
                    delete record.output;
                    delete record.workspace;
                    delete record.context;
                    delete record.promptFile;
                    delete record.allowFailure;
                    delete record.ui;
                    const nextProbe = { ...current, ...record } as typeof current;
                    (nextProbe as { id: string }).id = "probe";
                    commit(
                      model.getState().updateNode(probeSelection.startId, {
                        polling: { ...probeSelection.start.polling, probe: nextProbe },
                      } as Partial<WorkflowNode>),
                    );
                    return;
                  }
                  commit(model.getState().updateNode(nodeId, patch));
                }}
                onRoutingChange={changeRouting}
                onBufferValidityChange={onBufferValidityChange}
              />
            );
            return readOnlySource ? (
              <fieldset disabled className="editor-readonly-fieldset">
                {inspector}
              </fieldset>
            ) : (
              inspector
            );
          })()}
        </ProviderStateProvider>
      </div>

      <RunDialog
        open={runOpen}
        projectId={pid}
        workflowId={workflowId}
        workflowSourceBindingId={sourceBindingId}
        file={file}
        validation={validation.current ? validation.report : null}
        source={{
          label: sourceDestination.kind === "builtin" ? "Project source" : sourceDestination.label,
          kind: sourceDestination.kind,
          relativeFile: document.relativeFile,
          revision: document.etag,
          readOnly: document.editMode === "read-only" || binding?.editMode === "read-only",
        }}
        onClose={() => setRunOpen(false)}
        onPrepare={prepareRun}
        onStarted={(runId) => {
          setRunOpen(false);
          navigate(`/p/${pid}/r/${runId}`);
        }}
      />

      <ConfirmDialog
        open={conflictAction === "reload"}
        title="Reload from server"
        message="Discard every local edit in this editor and load the current file from disk?"
        confirmLabel="Reload and discard"
        danger
        busy={conflictBusy}
        onCancel={() => {
          if (conflictBusy) return;
          setConflictAction(null);
          setConflictError(null);
        }}
        onConfirm={() => void reloadFromServer()}
      >
        {conflictError === null ? null : (
          <p className="editor-form-error" role="alert">
            {conflictError}
          </p>
        )}
      </ConfirmDialog>
      <ConfirmDialog
        open={conflictAction === "overwrite"}
        title="Overwrite file"
        message="Replace the version on disk with this editor's local revision? This does not merge the other change."
        confirmLabel="Overwrite file"
        danger
        busy={conflictBusy}
        onCancel={() => {
          if (conflictBusy) return;
          setConflictAction(null);
          setConflictError(null);
        }}
        onConfirm={() => void overwriteServer()}
      >
        {conflictError === null ? null : (
          <p className="editor-form-error" role="alert">
            {conflictError}
          </p>
        )}
      </ConfirmDialog>

      <ConfirmDialog
        open={blocker.state === "blocked"}
        title="Leave this workflow?"
        message="This editor has unsaved changes. Leaving now discards them."
        confirmLabel="Discard changes"
        cancelLabel="Stay"
        danger
        onCancel={() => blocker.reset?.()}
        onConfirm={() => blocker.proceed?.()}
      />
    </div>
  );
}
