import type {
  ProjectWorkflowSourceView,
  WorkflowSourceHealth,
  WorkflowSourceView,
} from "@devchestra/api";
import { AlertTriangle, FolderGit2, RefreshCw, Trash2 } from "lucide-react";
import { type FormEvent, useEffect, useId, useState } from "react";
import { useParams } from "react-router-dom";
import { classifyError } from "../../api/client.js";
import { useBootstrap } from "../../api/hooks.js";
import {
  bindingLabel,
  useAttachWorkflowSource,
  useDetachWorkflowSource,
  useProjectWorkflowSources,
  useRegisterWorkflowSource,
  useRelinkWorkflowSource,
  useRemoveWorkflowSource,
  useUpdateProjectWorkflowSource,
  useWorkflowSources,
} from "../../api/workflowSources.js";
import { ConfirmDialog } from "../../editor/controls/ConfirmDialog.js";
import { Dialog } from "../../editor/controls/Dialog.js";
import { Switch } from "../../ui/Switch.js";
import { InlineError, LoadingState } from "../../ui/states.js";
import "../../styles/settings-sources.css";

const ALIAS_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/u;

const HEALTH_COPY: Record<
  WorkflowSourceHealth,
  { label: string; tone: "" | "green" | "amber" | "red" }
> = {
  ok: { label: "Healthy", tone: "green" },
  missing: { label: "Folder missing", tone: "red" },
  "invalid-manifest": { label: "Invalid manifest", tone: "red" },
  "missing-workflows-dir": { label: "Workflows folder missing", tone: "amber" },
};

function healthPill(health: WorkflowSourceHealth | undefined) {
  if (health === undefined) return <span className="pill">Health unknown</span>;
  const copy = HEALTH_COPY[health];
  return <span className={`pill ${copy.tone}`}>{copy.label}</span>;
}

function aliasError(alias: string): string | null {
  const trimmed = alias.trim();
  if (trimmed === "") return "Enter an alias.";
  if (!ALIAS_PATTERN.test(trimmed) || trimmed === "builtin") {
    return "Use a lowercase slug (letters, digits, dashes); 'builtin' is reserved.";
  }
  return null;
}

function SourceHealthLine({
  source,
  binding,
}: {
  source: WorkflowSourceView | undefined;
  binding?: ProjectWorkflowSourceView;
}) {
  if (binding?.kind === "builtin") {
    return (
      <div className="source-row-meta">
        {healthPill("ok")}
        <span className="faint">Built-in project source · .devchestra/workflows</span>
      </div>
    );
  }
  if (source === undefined) {
    return (
      <div className="source-row-meta">
        {healthPill(undefined)}
        <span className="faint">Source details unavailable.</span>
      </div>
    );
  }
  return (
    <div className="source-row-meta">
      {healthPill(source.health)}
      <span className="source-meta-item">
        <span className="faint">Source checkout</span>
        <span className="mono" title={source.canonicalRoot}>
          {source.canonicalRoot}
        </span>
      </span>
      <span className="source-meta-item">
        <span className="faint">Workflows</span>
        <span className="mono">{source.workflowsDir}</span>
      </span>
      {source.missing ? (
        <span className="source-warning">
          <AlertTriangle size={13} aria-hidden="true" /> The checkout is missing. Relink it before
          editing or running these workflows.
        </span>
      ) : null}
      {source.health === "invalid-manifest" || source.health === "missing-workflows-dir" ? (
        <span className="source-warning">
          <AlertTriangle size={13} aria-hidden="true" /> Fix the source layout or manifest in the
          checkout, then refresh.
        </span>
      ) : null}
    </div>
  );
}

function BindingRow({
  projectId,
  binding,
  source,
  onRelink,
  onDetach,
}: {
  projectId: string;
  binding: ProjectWorkflowSourceView;
  source: WorkflowSourceView | undefined;
  onRelink: (source: WorkflowSourceView) => void;
  onDetach: (binding: ProjectWorkflowSourceView) => void;
}) {
  const update = useUpdateProjectWorkflowSource(projectId);
  const label = bindingLabel(binding);
  const isBuiltin = binding.kind === "builtin";
  const [alias, setAlias] = useState(binding.alias ?? "");
  const [aliasNotice, setAliasNotice] = useState<string | null>(null);
  useEffect(() => {
    setAlias(binding.alias ?? "");
  }, [binding.alias]);

  const aliasProblem = aliasError(alias);
  const aliasChanged = alias.trim() !== (binding.alias ?? "");

  const saveAlias = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (isBuiltin || aliasProblem !== null || !aliasChanged) return;
    setAliasNotice(null);
    update.mutate(
      { bindingId: binding.bindingId, patch: { alias: alias.trim() } },
      {
        onSuccess: () => setAliasNotice("Alias saved."),
        onError: (error) => setAliasNotice(classifyError(error).message),
      },
    );
  };

  return (
    <div
      className="list-row source-binding-row"
      data-testid={`source-binding-${binding.bindingId}`}
    >
      <div className="source-binding-main">
        <div className="source-binding-head">
          <FolderGit2 size={15} aria-hidden="true" />
          <b>{isBuiltin ? "Project (built-in)" : label}</b>
          {!isBuiltin && source?.name != null && source.name !== label ? (
            <span className="faint source-name">{source.name}</span>
          ) : null}
          {binding.isDefault ? (
            <span className="pill green" data-testid={`source-default-${binding.bindingId}`}>
              Default destination
            </span>
          ) : null}
          {!binding.enabled ? <span className="pill amber">Disabled</span> : null}
        </div>
        <SourceHealthLine source={source} binding={binding} />
        {isBuiltin ? (
          <p className="faint source-hint">
            Always available for bare workflow IDs. It cannot be detached.
          </p>
        ) : (
          <>
            <div className="source-controls">
              {binding.alias !== null ? (
                <form className="source-alias-form" onSubmit={saveAlias} noValidate>
                  <label className="source-inline-field">
                    <span>Project-local alias</span>
                    <span className="source-input-with-action">
                      <input
                        className="input mono"
                        value={alias}
                        aria-label={`Alias for ${label}`}
                        onChange={(event) => setAlias(event.target.value)}
                        disabled={update.isPending}
                        aria-invalid={aliasProblem !== null && aliasChanged}
                      />
                      <button
                        type="submit"
                        className="btn sm"
                        disabled={!aliasChanged || aliasProblem !== null || update.isPending}
                      >
                        Save alias
                      </button>
                    </span>
                  </label>
                  {aliasNotice === null ? null : (
                    <span
                      className="faint source-field-note"
                      role={update.isError ? "alert" : "status"}
                    >
                      {aliasNotice}
                    </span>
                  )}
                </form>
              ) : null}
              <label className="source-inline-field">
                <span>Edit mode</span>
                <select
                  className="input"
                  aria-label={`Edit mode for ${label}`}
                  value={binding.editMode}
                  disabled={update.isPending}
                  onChange={(event) =>
                    update.mutate({
                      bindingId: binding.bindingId,
                      patch: { editMode: event.target.value as "editable" | "read-only" },
                    })
                  }
                >
                  <option value="editable">Editable</option>
                  <option value="read-only">Read-only</option>
                </select>
              </label>
              <div className="source-enable-field">
                <span className="source-field-label">Enabled</span>
                <Switch
                  checked={binding.enabled}
                  disabled={update.isPending}
                  label={`Enabled for ${label}`}
                  onChange={(next) =>
                    update.mutate({
                      bindingId: binding.bindingId,
                      patch: { enabled: next },
                    })
                  }
                />
              </div>
            </div>
            <div className="source-actions-row">
              {!binding.isDefault ? (
                <button
                  type="button"
                  className="btn sm"
                  disabled={update.isPending || !binding.enabled}
                  title={
                    !binding.enabled
                      ? "Enable this source before making it the default destination."
                      : "Preselect this source for newly created workflows."
                  }
                  onClick={() =>
                    update.mutate({
                      bindingId: binding.bindingId,
                      patch: { isDefault: true },
                    })
                  }
                >
                  Set as default
                </button>
              ) : null}
              {source !== undefined ? (
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => onRelink(source)}
                  disabled={update.isPending}
                >
                  <RefreshCw size={12} aria-hidden="true" /> Relink
                </button>
              ) : null}
              <button
                type="button"
                className="btn sm danger"
                onClick={() => onDetach(binding)}
                disabled={update.isPending}
              >
                <Trash2 size={12} aria-hidden="true" /> Detach
              </button>
            </div>
            {update.isError ? (
              <p className="exec-error" role="alert">
                {classifyError(update.error).message}
              </p>
            ) : null}
            <p className="faint source-hint">
              {binding.enabled
                ? binding.editMode === "read-only"
                  ? "Read-only: workflows can be read and run, but saves and deletes are rejected."
                  : "Editable: saves write to this source checkout, never to a run bundle."
                : "Disabled: workflows can be listed, but new saves, runs and triggers are blocked."}
            </p>
          </>
        )}
      </div>
    </div>
  );
}

function AttachExistingForm({
  projectId,
  sources,
}: {
  projectId: string;
  sources: readonly WorkflowSourceView[];
}) {
  const attach = useAttachWorkflowSource(projectId);
  const selectId = useId();
  const aliasId = useId();
  const [sourceId, setSourceId] = useState("");
  const [alias, setAlias] = useState("");
  const [editMode, setEditMode] = useState<"editable" | "read-only">("editable");
  const [enabled, setEnabled] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const problem = aliasError(alias);
  const canSubmit = sourceId !== "" && problem === null && !attach.isPending;

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (!canSubmit) return;
    setError(null);
    try {
      await attach.mutateAsync({
        sourceId,
        alias: alias.trim(),
        editMode,
        enabled,
      });
      setSourceId("");
      setAlias("");
      setEditMode("editable");
      setEnabled(true);
    } catch (failure) {
      setError(classifyError(failure).message);
    }
  };

  return (
    <section className="card source-card" aria-labelledby={`${selectId}-heading`}>
      <div className="card-head">
        <h3 id={`${selectId}-heading`}>Attach an existing source</h3>
      </div>
      <form className="card-body source-form" onSubmit={(event) => void submit(event)} noValidate>
        <div className="source-grid">
          <label className="exec-field" htmlFor={selectId}>
            <span className="exec-label">Registered source</span>
            <select
              id={selectId}
              className="input"
              value={sourceId}
              onChange={(event) => setSourceId(event.target.value)}
              disabled={sources.length === 0 || attach.isPending}
            >
              <option value="">
                {sources.length === 0 ? "No registered sources yet" : "Choose a source…"}
              </option>
              {sources.map((source) => (
                <option key={source.id} value={source.id}>
                  {source.name ?? source.id} · {source.canonicalRoot} (
                  {HEALTH_COPY[source.health].label})
                </option>
              ))}
            </select>
          </label>
          <label className="exec-field" htmlFor={aliasId}>
            <span className="exec-label">Project-local alias</span>
            <input
              id={aliasId}
              className="input mono"
              value={alias}
              onChange={(event) => setAlias(event.target.value)}
              placeholder="automation"
              disabled={attach.isPending}
              aria-invalid={alias !== "" && problem !== null}
            />
          </label>
          <label className="exec-field">
            <span className="exec-label">Edit mode</span>
            <select
              className="input"
              value={editMode}
              onChange={(event) => setEditMode(event.target.value as "editable" | "read-only")}
              disabled={attach.isPending}
            >
              <option value="editable">Editable</option>
              <option value="read-only">Read-only</option>
            </select>
          </label>
          <div className="source-enable-field">
            <span className="source-field-label">Enabled</span>
            <Switch
              checked={enabled}
              onChange={setEnabled}
              disabled={attach.isPending}
              label="Enabled for attached source"
            />
          </div>
        </div>
        {alias !== "" && problem !== null ? <p className="exec-hint">{problem}</p> : null}
        {error === null ? null : (
          <p className="exec-error" role="alert">
            {error}
          </p>
        )}
        <div className="source-actions">
          <button type="submit" className="btn" disabled={!canSubmit}>
            Attach source
          </button>
        </div>
      </form>
    </section>
  );
}

function RegisterSourceForm({ projectId }: { projectId: string }) {
  const register = useRegisterWorkflowSource();
  const attach = useAttachWorkflowSource(projectId);
  const pathId = useId();
  const nameId = useId();
  const aliasId = useId();
  const [path, setPath] = useState("");
  const [name, setName] = useState("");
  const [alias, setAlias] = useState("");
  const [editMode, setEditMode] = useState<"editable" | "read-only">("editable");
  const [enabled, setEnabled] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const problem = aliasError(alias);
  const canSubmit = path.trim() !== "" && problem === null && !pending;

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (!canSubmit) return;
    setPending(true);
    setError(null);
    try {
      const trimmedName = name.trim();
      const source = await register.mutateAsync({
        path: path.trim(),
        ...(trimmedName === "" ? {} : { name: trimmedName }),
      });
      await attach.mutateAsync({
        sourceId: source.id,
        alias: alias.trim(),
        editMode,
        enabled,
      });
      setPath("");
      setName("");
      setAlias("");
      setEditMode("editable");
      setEnabled(true);
    } catch (failure) {
      setError(classifyError(failure).message);
    } finally {
      setPending(false);
    }
  };

  return (
    <section className="card source-card" aria-labelledby={`${pathId}-heading`}>
      <div className="card-head">
        <h3 id={`${pathId}-heading`}>Register a folder source and attach it</h3>
      </div>
      <form className="card-body source-form" onSubmit={(event) => void submit(event)} noValidate>
        <div className="source-grid">
          <label className="exec-field" htmlFor={pathId}>
            <span className="exec-label">Local checkout path</span>
            <input
              id={pathId}
              className="input mono"
              value={path}
              onChange={(event) => setPath(event.target.value)}
              placeholder="/work/team-automation"
              disabled={pending}
              autoComplete="off"
            />
          </label>
          <label className="exec-field" htmlFor={nameId}>
            <span className="exec-label">Source name (optional)</span>
            <input
              id={nameId}
              className="input"
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="team-automation"
              disabled={pending}
              maxLength={200}
            />
          </label>
          <label className="exec-field" htmlFor={aliasId}>
            <span className="exec-label">Project-local alias</span>
            <input
              id={aliasId}
              className="input mono"
              value={alias}
              onChange={(event) => setAlias(event.target.value)}
              placeholder="automation"
              disabled={pending}
              aria-invalid={alias !== "" && problem !== null}
            />
          </label>
          <label className="exec-field">
            <span className="exec-label">Edit mode</span>
            <select
              className="input"
              value={editMode}
              onChange={(event) => setEditMode(event.target.value as "editable" | "read-only")}
              disabled={pending}
            >
              <option value="editable">Editable</option>
              <option value="read-only">Read-only</option>
            </select>
          </label>
          <div className="source-enable-field">
            <span className="source-field-label">Enabled</span>
            <Switch
              checked={enabled}
              onChange={setEnabled}
              disabled={pending}
              label="Enabled for registered source"
            />
          </div>
        </div>
        {alias !== "" && problem !== null ? <p className="exec-hint">{problem}</p> : null}
        <p className="exec-hint">
          Registration only reads the folder layout and manifest. It never executes source code,
          installs dependencies or contributes agent settings, credentials or MCP servers.
        </p>
        {error === null ? null : (
          <p className="exec-error" role="alert">
            {error}
          </p>
        )}
        <div className="source-actions">
          <button type="submit" className="btn primary" disabled={!canSubmit}>
            {pending ? "Registering…" : "Register and attach"}
          </button>
        </div>
      </form>
    </section>
  );
}

function ProjectSources({ projectId }: { projectId: string }) {
  const bindings = useProjectWorkflowSources(projectId);
  const sources = useWorkflowSources();
  const bootstrap = useBootstrap();
  const relink = useRelinkWorkflowSource();
  const removeSource = useRemoveWorkflowSource();
  const detach = useDetachWorkflowSource(projectId);
  const [relinking, setRelinking] = useState<WorkflowSourceView | null>(null);
  const [relinkPath, setRelinkPath] = useState("");
  const [relinkError, setRelinkError] = useState<string | null>(null);
  const [detaching, setDetaching] = useState<ProjectWorkflowSourceView | null>(null);
  const [detachError, setDetachError] = useState<string | null>(null);
  const [removing, setRemoving] = useState<WorkflowSourceView | null>(null);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const project = bootstrap.data?.projects.find((item) => item.id === projectId);

  const sourceById = new Map((sources.data?.items ?? []).map((source) => [source.id, source]));
  const attachedSourceIds = new Set(
    (bindings.data?.items ?? [])
      .map((binding) => binding.sourceId)
      .filter((id): id is string => id !== null),
  );
  const unattachedSources = (sources.data?.items ?? []).filter(
    (source) => !attachedSourceIds.has(source.id),
  );

  const openRelink = (source: WorkflowSourceView): void => {
    setRelinking(source);
    setRelinkPath(source.canonicalRoot);
    setRelinkError(null);
  };

  const submitRelink = async (): Promise<void> => {
    if (relinking === null || relinkPath.trim() === "") return;
    setRelinkError(null);
    try {
      await relink.mutateAsync({ sourceId: relinking.id, path: relinkPath.trim() });
      setRelinking(null);
      setNotice(`Relinked source to ${relinkPath.trim()}. Past run provenance is unchanged.`);
    } catch (failure) {
      setRelinkError(classifyError(failure).message);
    }
  };

  const confirmDetach = async (): Promise<void> => {
    if (detaching === null) return;
    setDetachError(null);
    try {
      await detach.mutateAsync(detaching.bindingId);
      setNotice(
        `Detached ${bindingLabel(detaching)}. Its triggers were disarmed; existing runs and history keep their frozen source references.`,
      );
      setDetaching(null);
    } catch (failure) {
      setDetachError(classifyError(failure).message);
    }
  };

  const confirmRemoveSource = async (): Promise<void> => {
    if (removing === null) return;
    setRemoveError(null);
    try {
      await removeSource.mutateAsync(removing.id);
      setNotice(`Removed source ${removing.name ?? removing.id}.`);
      setRemoving(null);
    } catch (failure) {
      setRemoveError(classifyError(failure).message);
    }
  };

  return (
    <div className="stack" style={{ gap: 12 }}>
      <div>
        <h2>Workflow sources</h2>
        <p className="faint">
          Attach local workflow checkouts to this product project. A source can be shared by
          multiple projects; project settings, model tiers, credentials and MCP servers stay with
          the product. Managed Git sources are not supported yet.
        </p>
      </div>
      {notice === null ? null : (
        <div className="note accent" role="status" data-testid="source-notice">
          <span>{notice}</span>
        </div>
      )}
      {bindings.isPending ? <LoadingState label="Loading workflow sources…" /> : null}
      {bindings.isError ? (
        <InlineError
          message={`Couldn't load workflow sources. ${classifyError(bindings.error).message}`}
        />
      ) : null}
      {bindings.data === undefined ? null : (
        <section className="card source-card" aria-label="Attached workflow sources">
          <div className="card-head">
            <h3>Attached sources</h3>
            <span className="sp" />
            <span className="faint">{project?.name ?? projectId}</span>
          </div>
          <div className="source-list" data-testid="attached-workflow-sources">
            {bindings.data.items.map((binding) => (
              <BindingRow
                key={binding.bindingId}
                projectId={projectId}
                binding={binding}
                source={binding.sourceId === null ? undefined : sourceById.get(binding.sourceId)}
                onRelink={openRelink}
                onDetach={(target) => {
                  setDetachError(null);
                  setDetaching(target);
                }}
              />
            ))}
          </div>
          <p className="faint source-footnote">
            Workflow cards and the editor identify each workflow by its source binding and workflow
            id. Bare workflow IDs always address the built-in project source.
          </p>
        </section>
      )}

      <AttachExistingForm projectId={projectId} sources={sources.data?.items ?? []} />
      <RegisterSourceForm projectId={projectId} />

      {sources.data !== undefined && sources.data.items.length > 0 ? (
        <section className="card source-card" aria-label="Registered sources">
          <div className="card-head">
            <h3>Registered sources</h3>
            <span className="sp" />
            {sources.isFetching ? <span className="faint">Refreshing…</span> : null}
          </div>
          <div className="source-list" data-testid="registered-workflow-sources">
            {sources.data.items.map((source) => {
              const attached = attachedSourceIds.has(source.id);
              return (
                <div className="list-row source-binding-row" key={source.id}>
                  <div className="source-binding-main">
                    <div className="source-binding-head">
                      <FolderGit2 size={15} aria-hidden="true" />
                      <b>{source.name ?? source.id}</b>
                      {attached ? (
                        <span className="pill green">Attached to this project</span>
                      ) : (
                        <span className="pill">Not attached here</span>
                      )}
                    </div>
                    <SourceHealthLine source={source} />
                    <div className="source-controls">
                      <button type="button" className="btn sm" onClick={() => openRelink(source)}>
                        <RefreshCw size={12} aria-hidden="true" /> Relink folder
                      </button>
                      <button
                        type="button"
                        className="btn sm danger"
                        disabled={attached}
                        title={
                          attached
                            ? "Detach this source from all attached projects before removing it."
                            : "Remove this registered source."
                        }
                        onClick={() => {
                          setRemoveError(null);
                          setRemoving(source);
                        }}
                      >
                        <Trash2 size={12} aria-hidden="true" /> Remove source
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
          {unattachedSources.length > 0 ? (
            <p className="faint source-footnote">
              Unattached sources can be attached to this or another product project without
              registering them again.
            </p>
          ) : null}
        </section>
      ) : null}

      <Dialog
        open={relinking !== null}
        title="Relink workflow source"
        description="Point this source at its moved checkout. The source ID, bindings and historical run provenance stay the same."
        onClose={() => setRelinking(null)}
        testId="source-relink-dialog"
        footer={
          <>
            <button
              type="button"
              className="btn"
              onClick={() => setRelinking(null)}
              disabled={relink.isPending}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn primary"
              onClick={() => void submitRelink()}
              disabled={relink.isPending || relinkPath.trim() === ""}
            >
              {relink.isPending ? "Relinking…" : "Relink source"}
            </button>
          </>
        }
      >
        <label className="editor-field">
          <span className="editor-field-label">Checkout path</span>
          <input
            className="input mono"
            value={relinkPath}
            onChange={(event) => setRelinkPath(event.target.value)}
            aria-label="Source checkout path"
            disabled={relink.isPending}
          />
        </label>
        {relinkError === null ? null : (
          <p className="editor-form-error" role="alert">
            {relinkError}
          </p>
        )}
      </Dialog>

      <ConfirmDialog
        open={detaching !== null}
        title="Detach workflow source"
        message={
          detaching === null
            ? ""
            : `Detach "${bindingLabel(detaching)}"? Armed webhook and polling triggers for this source are disarmed, and new manual runs through it are blocked. Already accepted or running work keeps its frozen bundle and can finish. Workflow files in the source checkout are untouched.`
        }
        confirmLabel="Detach"
        danger
        busy={detach.isPending}
        onCancel={() => {
          if (detach.isPending) return;
          setDetaching(null);
          setDetachError(null);
        }}
        onConfirm={() => void confirmDetach()}
      >
        {detachError === null ? null : (
          <p className="editor-form-error" role="alert">
            {detachError}
          </p>
        )}
      </ConfirmDialog>

      <ConfirmDialog
        open={removing !== null}
        title="Remove workflow source"
        message={
          removing === null
            ? ""
            : `Remove source "${removing.name ?? removing.id}"? Sources still attached to any project must be detached first. Historical run provenance is retained.`
        }
        confirmLabel="Remove source"
        danger
        busy={removeSource.isPending}
        onCancel={() => {
          if (removeSource.isPending) return;
          setRemoving(null);
          setRemoveError(null);
        }}
        onConfirm={() => void confirmRemoveSource()}
      >
        {removeError === null ? null : (
          <p className="editor-form-error" role="alert">
            {removeError}
          </p>
        )}
      </ConfirmDialog>
    </div>
  );
}

export function WorkflowSourcesPanel() {
  const { pid = "" } = useParams();
  if (pid === "") {
    return (
      <div className="stack" style={{ gap: 12 }}>
        <div>
          <h2>Workflow sources</h2>
          <p className="faint">
            Workflow sources are attached per product project. Open a project, then return to
            Settings to manage its sources.
          </p>
        </div>
        <div className="note" role="status" data-testid="workflow-sources-no-project">
          <span>Open a project to attach, relink or detach workflow sources.</span>
        </div>
      </div>
    );
  }
  return <ProjectSources projectId={pid} />;
}
