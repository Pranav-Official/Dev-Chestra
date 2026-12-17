import type { WorkflowTemplate } from "@devchestra/api";
import { workflowGroupKey } from "@devchestra/core";
import {
  MODEL_TIER_LABELS,
  parseWorkflowDraft,
  type ValidationReport,
  validateWorkflow,
  type WorkflowFile,
} from "@devchestra/schema";
import { useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  FileJson,
  FilePlus2,
  LayoutTemplate,
  Upload,
} from "lucide-react";
import { type ChangeEvent, useEffect, useId, useMemo, useRef, useState } from "react";
import { api, classifyError } from "../../api/client.js";
import { queryKeys, useWorkflowGroups } from "../../api/hooks.js";
import {
  bindingLabel,
  isExternalSource,
  useProjectWorkflowSources,
} from "../../api/workflowSources.js";
import { type WorkflowDocument, workflowApi } from "../api/workflowApi.js";
import { slugifyWorkflowId } from "../utils/exportWorkflow.js";
import {
  BLUEPRINT_CATEGORIES,
  type BlueprintCategory,
  type BlueprintDescriptor,
  type PreviewNodeKind,
  WORKFLOW_BLUEPRINTS,
} from "./blueprintsCatalog.js";
import { Dialog } from "./Dialog.js";

const ID_PATTERN = /^[a-z0-9-]{1,64}$/u;

export type CreateWorkflowDialogMode = "gallery" | "import";

const PREVIEW_NODE_W = 26;
const PREVIEW_NODE_H = 16;

function previewNodeTone(kind: PreviewNodeKind): string {
  switch (kind) {
    case "agent":
      return "bp-svg-node-accent";
    case "gate":
    case "join":
      return "bp-svg-node-info";
    case "approval":
      return "bp-svg-node-warn";
    case "loop":
    case "foreach":
      return "bp-svg-node-accent";
    case "start":
    case "end":
      return "bp-svg-node-terminal";
    default:
      return "bp-svg-node-neutral";
  }
}

function BlueprintTopologyPreview({ blueprint }: { blueprint: BlueprintDescriptor }) {
  const patternId = useId();
  if (blueprint.previewNodes.length === 0) {
    return (
      <div className="bp-preview bp-preview-empty" aria-hidden="true">
        <svg viewBox="0 0 236 84" className="bp-svg" role="presentation">
          <defs>
            <pattern id={patternId} width="12" height="12" patternUnits="userSpaceOnUse">
              <circle cx="2" cy="2" r="0.9" className="bp-svg-dot" />
            </pattern>
          </defs>
          <rect width="236" height="84" fill={`url(#${patternId})`} />
          <rect x="66" y="24" width="104" height="36" rx="6" className="bp-svg-empty-frame" />
          <text x="118" y="45" textAnchor="middle" className="bp-svg-empty-text">
            Empty canvas
          </text>
        </svg>
      </div>
    );
  }

  const byId = new Map(blueprint.previewNodes.map((n) => [n.id, n]));

  return (
    <div className="bp-preview" aria-hidden="true">
      <svg viewBox="0 0 236 84" className="bp-svg" role="presentation">
        <defs>
          <pattern id={patternId} width="12" height="12" patternUnits="userSpaceOnUse">
            <circle cx="2" cy="2" r="0.9" className="bp-svg-dot" />
          </pattern>
        </defs>
        <rect width="236" height="84" fill={`url(#${patternId})`} />
        {blueprint.previewEdges.map((edge) => {
          const src = byId.get(edge.from);
          const dst = byId.get(edge.to);
          if (src === undefined || dst === undefined) return null;
          const x1 = src.x + PREVIEW_NODE_W;
          const y1 = src.y + PREVIEW_NODE_H / 2;
          const x2 = dst.x;
          const y2 = dst.y + PREVIEW_NODE_H / 2;
          const dx = Math.max(10, (x2 - x1) * 0.5);
          const d = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
          return (
            <path
              key={`${edge.from}->${edge.to}`}
              d={d}
              className={`bp-svg-edge${edge.dashed ? " dashed" : ""}`}
            />
          );
        })}
        {blueprint.previewNodes.map((node) => (
          <g key={node.id} transform={`translate(${node.x}, ${node.y})`}>
            <rect
              width={PREVIEW_NODE_W}
              height={PREVIEW_NODE_H}
              rx="4"
              className={`bp-svg-node ${previewNodeTone(node.kind)}`}
            />
            <text
              x={PREVIEW_NODE_W / 2}
              y={PREVIEW_NODE_H / 2 + 2.5}
              textAnchor="middle"
              className="bp-svg-label"
            >
              {node.shortLabel}
            </text>
          </g>
        ))}
      </svg>
    </div>
  );
}

interface ParsedImportState {
  status: "empty" | "parse_error" | "parsed";
  workflow?: WorkflowFile;
  report?: ValidationReport;
  message?: string;
}

function inspectImportedJson(rawText: string): ParsedImportState {
  const trimmed = rawText.trim();
  if (trimmed === "") return { status: "empty" };
  let raw: unknown;
  try {
    raw = JSON.parse(trimmed);
  } catch (error) {
    return {
      status: "parse_error",
      message: error instanceof Error ? `Invalid JSON: ${error.message}` : "Invalid JSON syntax.",
    };
  }
  const parsed = parseWorkflowDraft(raw);
  if (!parsed.ok) {
    return { status: "parse_error", message: parsed.error.message };
  }
  const report = validateWorkflow(parsed.value);
  return { status: "parsed", workflow: parsed.value, report };
}

export function CreateWorkflowDialog({
  open,
  projectId,
  initialMode = "gallery",
  initialSourceBindingId,
  onClose,
  onCreated,
}: {
  open: boolean;
  projectId: string;
  initialMode?: CreateWorkflowDialogMode;
  /** Preselected destination source from a workflow source filter. */
  initialSourceBindingId?: string | undefined;
  onClose: () => void;
  onCreated: (document: WorkflowDocument) => void;
}) {
  const groups = useWorkflowGroups(projectId, open);
  const sources = useProjectWorkflowSources(projectId, open);
  const client = useQueryClient();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const destinationTouched = useRef(false);
  const [destinationBindingId, setDestinationBindingId] = useState(initialSourceBindingId ?? "");

  const [mode, setMode] = useState<CreateWorkflowDialogMode>(initialMode);
  const [category, setCategory] = useState<"All" | BlueprintCategory>("All");
  const [groupId, setGroupId] = useState("");
  const [created, setCreated] = useState<WorkflowDocument | null>(null);
  const [name, setName] = useState("");
  const [id, setId] = useState("");
  const [template, setTemplate] = useState<WorkflowTemplate>("blank");
  const [importText, setImportText] = useState("");
  const [importFileName, setImportFileName] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  useEffect(() => {
    if (!open) return;
    setMode(initialMode);
    setCategory("All");
    setName("");
    setGroupId("");
    setCreated(null);
    setId("");
    setTemplate("blank");
    setImportText("");
    setImportFileName(null);
    setError(null);
    setPending(false);
    destinationTouched.current = false;
    setDestinationBindingId(initialSourceBindingId ?? "");
  }, [open, initialMode, initialSourceBindingId]);

  const destinations = (sources.data?.items ?? []).filter(
    (binding) => binding.enabled && (binding.kind === "builtin" || binding.editMode === "editable"),
  );

  useEffect(() => {
    if (!open || sources.data === undefined || destinationTouched.current) return;
    const requested =
      initialSourceBindingId === undefined
        ? undefined
        : destinations.find(
            (binding) =>
              (binding.kind === "builtin" ? "" : binding.bindingId) === initialSourceBindingId,
          );
    const chosen =
      requested ??
      destinations.find((binding) => binding.isDefault) ??
      destinations.find((binding) => binding.kind === "builtin") ??
      destinations[0];
    if (chosen !== undefined) {
      setDestinationBindingId(chosen.kind === "builtin" ? "" : chosen.bindingId);
    }
  }, [open, sources.data, initialSourceBindingId, destinations]);

  const parsedImport = useMemo(() => inspectImportedJson(importText), [importText]);

  const visibleBlueprints = useMemo(
    () =>
      category === "All"
        ? WORKFLOW_BLUEPRINTS
        : WORKFLOW_BLUEPRINTS.filter((bp) => bp.category === category),
    [category],
  );

  const selectedBlueprint = useMemo(
    () => WORKFLOW_BLUEPRINTS.find((bp) => bp.id === template) ?? WORKFLOW_BLUEPRINTS[0],
    [template],
  );

  const idInvalid = id !== "" && !ID_PATTERN.test(id);
  const importReady = mode === "import" ? parsedImport.status === "parsed" : true;
  const canSubmit = name.trim() !== "" && !idInvalid && importReady && !pending && created === null;

  const applyImportedMetadata = (rawText: string) => {
    const inspected = inspectImportedJson(rawText);
    if (inspected.status === "parsed" && inspected.workflow !== undefined) {
      if (name.trim() === "" && inspected.workflow.name.trim() !== "") {
        setName(inspected.workflow.name);
      }
      if (id.trim() === "" && ID_PATTERN.test(inspected.workflow.id)) {
        setId(inspected.workflow.id);
      }
    }
  };

  const handleImportTextChange = (next: string) => {
    setImportText(next);
    setError(null);
    applyImportedMetadata(next);
  };

  const handleFileUpload = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file === undefined) return;
    try {
      const text = await file.text();
      setImportFileName(file.name);
      setImportText(text);
      setError(null);
      applyImportedMetadata(text);
    } catch {
      setError("Could not read the selected file.");
    }
  };

  const submit = async (): Promise<void> => {
    if (!canSubmit) return;
    setPending(true);
    setError(null);
    try {
      const trimmedName = name.trim();
      const destination = destinationBindingId === "" ? undefined : destinationBindingId;
      const selectedDestination = destinations.find(
        (binding) => (binding.kind === "builtin" ? "" : binding.bindingId) === destinationBindingId,
      );
      const explicitDestination =
        selectedDestination?.kind === "local-checkout" ? destination : undefined;
      let document: WorkflowDocument;
      if (mode === "import" && parsedImport.status === "parsed" && parsedImport.workflow) {
        const finalId = id !== "" ? id : slugifyWorkflowId(trimmedName);
        const workflow: WorkflowFile = {
          ...parsedImport.workflow,
          id: finalId,
          name: trimmedName,
        };
        const input = { name: trimmedName, id: finalId, workflow };
        document =
          explicitDestination === undefined
            ? await workflowApi.create(projectId, input)
            : await workflowApi.create(projectId, input, {
                sourceBindingId: explicitDestination,
              });
      } else {
        const input = {
          name: trimmedName,
          ...(id === "" ? {} : { id }),
          template,
        };
        document =
          explicitDestination === undefined
            ? await workflowApi.create(projectId, input)
            : await workflowApi.create(projectId, input, {
                sourceBindingId: explicitDestination,
              });
      }

      if (groupId && groups.data) {
        try {
          const membershipKey = workflowGroupKey({
            sourceBindingId: isExternalSource(document)
              ? (document.sourceBindingId ?? explicitDestination ?? null)
              : null,
            workflowId: document.workflow.id,
          });
          const updated = await api.saveWorkflowGroups(
            projectId,
            {
              ...groups.data.document,
              memberships: { ...groups.data.document.memberships, [membershipKey]: groupId },
            },
            groups.data.etag,
          );
          client.setQueryData(queryKeys.groups(projectId), updated);
        } catch (failure) {
          setCreated(document);
          setError(`Workflow created ungrouped. ${classifyError(failure).message}`);
          void client.invalidateQueries({ queryKey: queryKeys.groups(projectId) });
          setPending(false);
          return;
        }
      }
      onCreated(document);
    } catch (failure) {
      setError(classifyError(failure).message);
      setPending(false);
    }
  };

  return (
    <Dialog
      open={open}
      wide
      title={mode === "import" ? "Import workflow JSON" : "New workflow"}
      description="Choose a curated blueprint or import a workflow JSON file. Creating a workflow opens it in the editor and never starts a run."
      onClose={pending ? () => undefined : onClose}
      testId="create-workflow-dialog"
      bodyClassName="bp-dialog-body"
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={pending}>
            Cancel
          </button>
          {created ? (
            <button type="button" className="btn primary" onClick={() => onCreated(created)}>
              Open workflow
            </button>
          ) : (
            <button
              type="button"
              className="btn primary"
              onClick={() => void submit()}
              disabled={!canSubmit}
            >
              {mode === "import" ? (
                <Upload size={14} aria-hidden="true" />
              ) : (
                <FilePlus2 size={14} aria-hidden="true" />
              )}
              {pending
                ? mode === "import"
                  ? "Importing…"
                  : "Creating…"
                : mode === "import"
                  ? "Import workflow"
                  : "Create workflow"}
            </button>
          )}
        </>
      }
    >
      <div className="bp-mode-tabs" role="tablist" aria-label="Workflow creation mode">
        <button
          type="button"
          role="tab"
          aria-selected={mode === "gallery"}
          className={`bp-mode-tab${mode === "gallery" ? " active" : ""}`}
          onClick={() => {
            setMode("gallery");
            setError(null);
          }}
          disabled={pending}
          data-testid="create-mode-gallery"
        >
          <LayoutTemplate size={14} aria-hidden="true" />
          Blueprint gallery
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mode === "import"}
          className={`bp-mode-tab${mode === "import" ? " active" : ""}`}
          onClick={() => {
            setMode("import");
            setError(null);
          }}
          disabled={pending}
          data-testid="create-mode-import"
        >
          <FileJson size={14} aria-hidden="true" />
          Import JSON
        </button>
      </div>

      <form
        className="editor-form bp-form"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        {mode === "gallery" ? (
          <div className="bp-gallery-section">
            <fieldset className="bp-categories">
              <legend className="sr-only">Blueprint categories</legend>
              {BLUEPRINT_CATEGORIES.map((cat) => (
                <button
                  key={cat}
                  type="button"
                  className={`bp-cat-pill${category === cat ? " active" : ""}`}
                  aria-pressed={category === cat}
                  onClick={() => setCategory(cat)}
                  disabled={pending}
                  data-testid={`bp-cat-${cat.toLowerCase().replace(/\s+/gu, "-")}`}
                >
                  {cat}
                </button>
              ))}
            </fieldset>

            <fieldset className="bp-grid">
              <legend className="sr-only">Workflow blueprints</legend>
              {visibleBlueprints.map((bp) => {
                const selected = template === bp.id;
                return (
                  <button
                    key={bp.id}
                    type="button"
                    aria-pressed={selected}
                    className={`bp-card${selected ? " selected" : ""}`}
                    onClick={() => setTemplate(bp.id)}
                    disabled={pending}
                    data-testid={`blueprint-card-${bp.id}`}
                  >
                    <BlueprintTopologyPreview blueprint={bp} />
                    <div className="bp-card-head">
                      <span className="bp-card-title">{bp.title}</span>
                      {selected ? (
                        <span className="bp-selected-check" aria-hidden="true">
                          <Check size={12} />
                        </span>
                      ) : null}
                    </div>
                    <p className="bp-card-desc">{bp.description}</p>
                    <div className="bp-card-badges">
                      <span className="bp-badge">
                        {bp.nodeCount === 0 ? "Empty" : `${bp.nodeCount} nodes`}
                      </span>
                      {bp.tiers.map((tier) => (
                        <span key={tier} className={`bp-badge bp-badge-tier-${tier}`}>
                          {MODEL_TIER_LABELS[tier]}
                        </span>
                      ))}
                      {bp.highlights.map((tag) => (
                        <span key={tag} className="bp-badge bp-badge-subtle">
                          {tag}
                        </span>
                      ))}
                    </div>
                  </button>
                );
              })}
            </fieldset>
          </div>
        ) : (
          <div className="bp-import-section" data-testid="import-json-panel">
            <div className="bp-import-toolbar">
              <span className="editor-field-label">Workflow JSON</span>
              <span className="sp" />
              {importFileName !== null ? (
                <span className="faint mono">{importFileName}</span>
              ) : null}
              <input
                ref={fileInputRef}
                type="file"
                accept=".json,application/json"
                className="sr-only"
                aria-label="Upload workflow JSON file"
                onChange={(event) => void handleFileUpload(event)}
              />
              <button
                type="button"
                className="btn sm"
                onClick={() => fileInputRef.current?.click()}
                disabled={pending}
              >
                <Upload size={13} aria-hidden="true" />
                Choose .json file
              </button>
            </div>
            <textarea
              className="input bp-import-textarea mono"
              aria-label="Workflow JSON"
              placeholder='Paste exported workflow JSON here (e.g. { "schemaVersion": 1, "id": "my-flow", ... })'
              value={importText}
              onChange={(event) => handleImportTextChange(event.target.value)}
              spellCheck={false}
              rows={8}
              disabled={pending}
              data-testid="import-json-textarea"
            />
            {parsedImport.status === "parse_error" ? (
              <div
                className="bp-import-status red"
                role="alert"
                data-testid="import-validation-error"
              >
                <AlertTriangle size={14} aria-hidden="true" />
                <span>{parsedImport.message}</span>
              </div>
            ) : parsedImport.status === "parsed" && parsedImport.workflow && parsedImport.report ? (
              <div
                className={`bp-import-status ${parsedImport.report.ok ? "green" : "amber"}`}
                role="status"
                data-testid="import-validation-ok"
              >
                {parsedImport.report.ok ? (
                  <CheckCircle2 size={14} aria-hidden="true" />
                ) : (
                  <AlertTriangle size={14} aria-hidden="true" />
                )}
                <span>
                  {parsedImport.report.ok
                    ? `Valid workflow · ${parsedImport.workflow.graph.nodes.length} nodes, ${parsedImport.workflow.graph.edges.length} edges${
                        parsedImport.report.warnings.length > 0
                          ? ` · ${parsedImport.report.warnings.length} warning(s)`
                          : ""
                      }`
                    : `Parsed draft (${parsedImport.workflow.graph.nodes.length} nodes) with ${parsedImport.report.errors.length} validation error(s): ${parsedImport.report.errors[0]?.message ?? "fix in editor"}`}
                </span>
              </div>
            ) : (
              <p className="editor-field-hint">
                Paste a workflow file or upload a <code className="mono">.json</code> export.
                Client-side schema validation runs automatically.
              </p>
            )}
          </div>
        )}

        <div className="bp-meta-row">
          <label className="editor-field">
            <span className="editor-field-label">Name</span>
            <input
              className="input"
              value={name}
              aria-label="Name"
              placeholder={
                mode === "gallery" && selectedBlueprint !== undefined
                  ? selectedBlueprint.title
                  : "My workflow"
              }
              onChange={(event) => setName(event.target.value)}
              maxLength={200}
              required
              disabled={pending}
            />
          </label>
          <label className="editor-field">
            <span className="editor-field-label">Workflow id (optional)</span>
            <input
              className="input"
              value={id}
              aria-label="Workflow id (optional)"
              onChange={(event) => setId(event.target.value.trim())}
              placeholder={name.trim() ? slugifyWorkflowId(name) : "derived-from-name"}
              spellCheck={false}
              autoComplete="off"
              aria-invalid={idInvalid}
              disabled={pending}
            />
            {idInvalid ? (
              <span className="editor-field-error" role="alert">
                Use lowercase letters, digits and dashes only.
              </span>
            ) : null}
          </label>
        </div>

        {destinations.length > 0 ? (
          <label className="editor-field">
            <span className="editor-field-label">Save to source</span>
            <select
              className="input"
              value={destinationBindingId}
              aria-label="Workflow source destination"
              disabled={pending || created !== null}
              onChange={(event) => {
                destinationTouched.current = true;
                setDestinationBindingId(event.target.value);
              }}
            >
              {destinations.map((binding) => (
                <option
                  key={binding.bindingId}
                  value={binding.kind === "builtin" ? "" : binding.bindingId}
                >
                  {binding.kind === "builtin"
                    ? "Project (built-in source)"
                    : `${bindingLabel(binding)} · ${binding.editMode}`}
                </option>
              ))}
            </select>
            <span className="editor-field-hint">
              New workflows are written to this source checkout. Setting a default in Settings only
              changes this preselection.
            </span>
          </label>
        ) : null}

        {groups.data && groups.data.document.groups.length > 0 ? (
          <label className="editor-field">
            <span className="editor-field-label">Group</span>
            <select
              className="input"
              value={groupId}
              disabled={pending || created !== null}
              onChange={(event) => setGroupId(event.target.value)}
            >
              <option value="">Ungrouped</option>
              {groups.data.document.groups.map((group) => (
                <option key={group.id} value={group.id}>
                  {group.name}
                </option>
              ))}
            </select>
          </label>
        ) : null}

        {error === null ? null : (
          <p className="editor-form-error" role="alert" data-testid="create-workflow-error">
            {error}
          </p>
        )}
      </form>
    </Dialog>
  );
}
