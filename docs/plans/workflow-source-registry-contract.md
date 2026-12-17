# Workflow source registry — integration contract

Status: signatures frozen by the registry/authoring agent (2026-12-17) for the
parallel engine/CLI (`bundles.ts`, freeze, execution env) and web/triggers
agents. Plan: `docs/plans/external-workflow-sources.md`. Scope: existing local
checkouts only; managed Git deferred. One source may be attached to many
projects. Bare workflow IDs/routes/commands keep built-in semantics forever;
an explicit `sourceBindingId` (query param `?sourceBindingId=`) selects an
external source. `alias:workflowId` is CLI presentation only — never put a
qualifier into a schema workflow `id` (still `^[a-z0-9-]{1,64}$`, still equal
to the filename stem).

## Core types (`@devchestra/core`, `workflow-source.ts`)

```ts
export type WorkflowSourceId = Brand<string, "WorkflowSourceId">;          // wfs_<ulid>
export type WorkflowSourceBindingId = Brand<string, "WorkflowSourceBindingId">; // wfsb_<ulid>
export const BUILT_IN_SOURCE_BINDING_ID = "builtin"; // sentinel when no registry is configured
export const SOURCE_MANIFEST_FILE = "devchestra-source.json";
export const WORKFLOW_SOURCE_ALIAS_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/u; // "builtin" reserved
export interface WorkflowSourceManifest { version: 1; workflowsDir: string; bundlePaths: string[] }
export interface WorkflowRef { projectId: string; sourceBindingId: string | null; workflowId: string }
export interface WorkflowRunSourceProvenance {
  sourceBindingId?: string | null; workflowSourceId?: string | null;
  workflowRelativePath?: string | null; sourceAlias?: string | null;
  bundleDigest?: string | null; snapshotId?: string | null;
}
export function formatQualifiedWorkflowId(alias: string, workflowId: string): string; // "alias:review"
export function parseQualifiedWorkflowId(value: string): { alias: string; workflowId: string } | null;
export function workflowGroupKey(ref: { sourceBindingId: string | null; workflowId: string }): string;
// builtin (null/"builtin") -> bare workflowId; external -> "<bindingId>:<workflowId>"
```

## Store (`@devchestra/store`, migration `0016_workflow_sources.sql`)

Tables `workflow_sources` (kind `local-checkout`, canonical root UNIQUE among
non-removed rows, soft-remove via `removed_at`) and
`project_workflow_sources` (binding rows; `source_id NULL` ⇔ built-in;
`detached_at` soft-detach; alias UNIQUE per project among active bindings; one
active `(project, source)` pair; exactly one `is_default` active binding per
project). `runs` gains nullable `source_binding_id`, `workflow_source_id`,
`workflow_relative_path`, `source_alias`, `source_bundle_digest`,
`source_snapshot_id` (legacy rows NULL = built-in legacy; never FK-enforced so
history survives detach/removal).

```ts
store.workflowSources.register(input: { canonicalRoot: string; name?: string | null; id?: string }): WorkflowSourceRecord
store.workflowSources.get(sourceId): WorkflowSourceRecord | null
store.workflowSources.list(): WorkflowSourceRecord[]
store.workflowSources.findByCanonicalRoot(root): WorkflowSourceRecord | null
store.workflowSources.relink(input: { sourceId: string; canonicalRoot: string }): WorkflowSourceRecord
store.workflowSources.remove(sourceId): void // E_CONFLICT while an active binding references it
store.workflowSources.attach(input: { projectId: string; sourceId: string; alias: string;
  editMode?: "editable" | "read-only"; enabled?: boolean }): ProjectWorkflowSourceBindingRecord
store.workflowSources.getBinding(bindingId): ProjectWorkflowSourceBindingRecord | null        // any state
store.workflowSources.getActiveBinding(projectId, bindingId): ProjectWorkflowSourceBindingRecord | null
store.workflowSources.getBindingByAlias(projectId, alias): ProjectWorkflowSourceBindingRecord | null // active only
store.workflowSources.listBindingsForProject(projectId, opts?: { includeDetached?: boolean }): ProjectWorkflowSourceBindingRecord[]
store.workflowSources.listBindingsForSource(sourceId, opts?: { includeDetached?: boolean }): ProjectWorkflowSourceBindingRecord[]
store.workflowSources.ensureBuiltInBinding(projectId): ProjectWorkflowSourceBindingRecord   // lazy backfill
store.workflowSources.updateBinding(input: { projectId: string; bindingId: string; alias?: string;
  enabled?: boolean; editMode?: "editable" | "read-only"; isDefault?: boolean }): ProjectWorkflowSourceBindingRecord
store.workflowSources.detach(projectId, bindingId): ProjectWorkflowSourceBindingRecord      // builtin -> E_CONFLICT
```

`WorkflowSourceRecord = { id, kind: "local-checkout", name: string | null,
canonicalRoot, createdAt, updatedAt, removedAt: number | null }`.
`ProjectWorkflowSourceBindingRecord = { id, projectId, sourceId: string | null,
kind: "builtin" | "local-checkout", alias: string | null, enabled, editMode,
isDefault, layoutRevision, createdAt, updatedAt, detachedAt: number | null }`.
Built-in bindings are created by `projects.ensure` and backfilled lazily by
`ensureBuiltInBinding` (no SQL id minting). Store minting: `wfs_`/`wfsb_` +
ULID from the store `IdGen`.

Run provenance plumbing (engine agent populates, registry agent stores):
`CreateRunInput.source?: WorkflowRunSourceProvenance`. When `sourceBindingId`
is present the store requires an existing binding row for that project
(detached-at-creation rejected by the service layer, not the store).
`RunRecord`/`RunSummary` expose the six columns as optional nullable fields.
`RunListFilters.sourceBindingId?: string` filters history; cursor fingerprints
include it. `runs.archiveWorkflow(projectId, workflowId, sourceBindingId?)` and
`runs.pruneProbeRuns(projectId, workflowId, keep, sourceBindingId?)`: omitted
binding = legacy all-bindings behavior; explicit binding archives/prunes only
that binding (`null`/`"builtin"` matches legacy-NULL rows AND the project's
built-in binding row). `runs.workflowSummaries(projectId, { sourceBindingId? })`
partitions by `(source_binding_id, workflow_id)`. **Idempotency fingerprints
are caller-owned: engine/CLI must include bindingId + bundle digest.**

## Server service (`packages/server/src/workflow-sources/registry.ts`, exported from `@devchestra/server`)

```ts
export interface WorkflowSourceRegistryPort { /* structural subset of store.workflowSources above; records are the core/store types */ }
export interface ManagedWorkflowSourceView {
  source: WorkflowSourceRecord; manifest: WorkflowSourceManifest | null;
  health: "ok" | "missing" | "invalid-manifest" | "missing-workflows-dir";
  missing: boolean; workflowsDir: string; // relative POSIX dir inside root
}
export interface ResolvedWorkflowSource {
  projectId: string;
  bindingId: string | null;        // null only for no-registry built-in fallback
  sourceId: string | null;         // null for built-in
  kind: "builtin" | "local-checkout";
  alias: string | null;            // null for built-in
  enabled: boolean; editMode: "editable" | "read-only"; isDefault: boolean; layoutRevision: number;
  root: string;                    // canonical source root (project root for built-in)
  workflowsDir: string;            // ABSOLUTE canonical workflows directory
  workflowsRelativeDir: string;    // POSIX relative to root, e.g. "workflows"
  manifest: WorkflowSourceManifest | null;
  bundlePaths: string[];           // POSIX relative to root (manifest or legacy default)
  editable: boolean;               // enabled editMode && !missing
  missing: boolean;
}
export interface WorkflowSourceServiceDeps {
  registry: WorkflowSourceRegistryPort; dataDir: string; now?: () => number;
  /** Runs before detach commits; throwing aborts detach. Web/triggers agent wires disarm here. */
  onDetachBinding?: (input: { binding: ProjectWorkflowSourceBindingRecord; resolved: ResolvedWorkflowSource; workflowIds: string[] }) => Promise<void> | void;
}
export class WorkflowSourceService {
  registerLocalSource(input: { path: string; name?: string }): ManagedWorkflowSourceView
  listSources(): ManagedWorkflowSourceView[]
  getSource(sourceId: string): ManagedWorkflowSourceView
  relinkSource(sourceId: string, path: string): ManagedWorkflowSourceView
  removeSource(sourceId: string): void
  attachToProject(project: WorkflowProject, input: { sourceId: string; alias: string; editMode?: ...; enabled?: boolean }): ProjectWorkflowSourceBindingRecord
  registerAndAttachToProject(project: WorkflowProject, input: { path: string; name?: string; alias: string; editMode?: ...; enabled?: boolean }): { source: ManagedWorkflowSourceView; binding: ProjectWorkflowSourceBindingRecord }
  listBindings(projectId: string): ProjectWorkflowSourceBindingRecord[]   // active, built-in first
  getBinding(projectId: string, bindingId: string): ProjectWorkflowSourceBindingRecord
  updateBinding(projectId: string, bindingId: string, patch): ProjectWorkflowSourceBindingRecord
  setDefaultBinding(projectId: string, bindingId: string): ProjectWorkflowSourceBindingRecord
  detachFromProject(project: WorkflowProject, bindingId: string): Promise<ProjectWorkflowSourceBindingRecord>
  resolve(project: WorkflowProject, sourceBindingId?: string | null): ResolvedWorkflowSource
  resolveByAlias(project: WorkflowProject, alias: string): ResolvedWorkflowSource
  exclusive<T>(project: WorkflowProject, run: () => Promise<T>, sourceBindingId?: string | null): Promise<T> // lock key = canonical source root
}
export function readSourceManifest(root: string): WorkflowSourceManifest | null  // strict v1 validation
export function canonicalSourceRoot(path: string, dataDir: string): string      // realpath dir, dataDir-overlap rejected
```

Resolution rules: omitted/`null`/`"builtin"` bindingId ⇒ built-in (never
searches attached sources). Unknown/detached binding ⇒ `E_NOT_FOUND`; binding
of another project ⇒ `E_NOT_FOUND` (no cross-project oracle). Disabled binding
⇒ reads/list/get allowed, create/save/delete/run/child ⇒ `E_CONFLICT`.
Read-only binding ⇒ create/save/delete ⇒ `E_FORBIDDEN`; reads and runs allowed.

Manifest rules (`devchestra-source.json`, ≤256 KiB, regular non-symlink file):
strict keys only; `version === 1`; `workflowsDir` and each `bundlePaths` entry
a clean relative POSIX path (`.` allowed only in `bundlePaths`); no dupes;
`workflowsDir` must be covered by a bundle path. No manifest ⇒ legacy layout
`workflowsDir: ".devchestra/workflows"`, `bundlePaths: [".devchestra/workflows"]`.

## Authoring (`ManagedWorkflowService`, `packages/server/src/workflows/`)

Deps gain `sources?: WorkflowSourceService`. Every method gains a trailing
options arg (existing positional calls unchanged):

```ts
listPage(project, { cursor?, limit, sourceBindingId? })
get(project, id, opts?: { sourceBindingId? })
create(project, input, opts?: { sourceBindingId? })
save(project, id, workflow, expectedEtag, opts?: { sourceBindingId? })
remove(project, id, expectedEtag, opts?: { sourceBindingId? })
validate(project, id, workflow, opts?: { sourceBindingId? })   // still validates vs TARGET project kind/providers
run(project, id, input, opts?: { sourceBindingId? })
readChildNormalized(project, workflowId, opts?: { sourceBindingId? } | { resolved?: ResolvedWorkflowSource })
exclusive(project, run, opts?: { sourceBindingId? })           // locks canonical SOURCE root
```

`WorkflowListItemView`/`WorkflowDocumentView` gain optional `sourceBindingId`,
`workflowSourceId`, `sourceAlias`, `editMode`, `sourceKind`. `RunWorkflowSnapshot`
gains the same plus `workflowRelativePath` (relative to the SOURCE root, e.g.
`workflows/review.json`). `ResolvedChildWorkflow` gains optional
`sourceBindingId`, `workflowSourceId`, `relativeFile`, `sourceAlias`.

Prompts: for external sources `run()`/`readChildNormalized()` resolve
`promptFile` from the source root (contained, non-symlink, ≤1 MiB) and inline
via `normalizeWorkflow(..., { prompts })`. Built-in keeps today's rejection of
`promptFile` in managed runs. Bundle agent: staged-bundle freeze must apply
the same source-root-relative prompt rule and must tolerate already-inlined
prompts; prompts outside declared `bundlePaths` are the bundle agent's gate.

## HTTP + API client

Workflow routes accept `?sourceBindingId=` on list/create/get/save/delete/
validate/run (`POST .../workflows/:wid/runs` included; legacy project-relative
`POST /api/projects/:pid/runs` is unchanged — engine/CLI agent gap, see below).
New routes (session+CSRF guarded like the rest):

```
POST   /api/workflow-sources                          { path, name? } -> 201 WorkflowSourceView
GET    /api/workflow-sources                          -> { items: WorkflowSourceView[] }
GET    /api/workflow-sources/:sourceId                -> WorkflowSourceView
PUT    /api/workflow-sources/:sourceId/relink         { path } -> WorkflowSourceView
DELETE /api/workflow-sources/:sourceId                -> 204 (409 while attached)
GET    /api/projects/:pid/workflow-sources            -> { items: ProjectWorkflowSourceView[] }
POST   /api/projects/:pid/workflow-sources            { sourceId, alias, editMode?, enabled? } -> 201
GET    /api/projects/:pid/workflow-sources/:bindingId -> ProjectWorkflowSourceView
PATCH  /api/projects/:pid/workflow-sources/:bindingId { alias?, enabled?, editMode?, isDefault? }
DELETE /api/projects/:pid/workflow-sources/:bindingId -> 204 (detach; built-in -> 409)
```

`@devchestra/api`: DTOs/schemas in `workflow-source-dto.ts`
(`WorkflowSourceView`, `ProjectWorkflowSourceView`, request schemas,
`sourceBindingIdSchema`, `workflowSourceManifestSchema`); client methods
`registerWorkflowSource/listWorkflowSources/getWorkflowSource/
relinkWorkflowSource/removeWorkflowSource/listProjectWorkflowSources/
attachWorkflowSource/getProjectWorkflowSource/updateProjectWorkflowSource/
detachWorkflowSource`. Workflow client methods gain `options.sourceBindingId`
(`WorkflowSourceOptions`) passed as the query param; `WorkflowListQuery`,
`WorkflowListItem`, `WorkflowDocumentResponse`, `RunSummary`,
`RunListQuery` gain optional source fields. Browser composition:
`BrowserAppDeps.workflowSourceService` (optional; defaults to a service over
`store.workflowSources` when the query port exposes it, else built-in-only),
`BrowserQueryPort.workflowSources?` + `ListRunsQuery.sourceBindingId?` +
`archiveWorkflowRuns(projectId, workflowId, sourceBindingId?)`.

## Identity-collision audit (all `(projectId, workflowId)` sites)

| Site | Handling |
|---|---|
| Workflow files/ETags | Per-source dirs + source-root locks; bare = built-in |
| Groups (`workflow-groups.json`) | Memberships keyed `workflowGroupKey` (bare for built-in). `saveWorkflowGroups` accepts `knownWorkflowKeys`; routes compute them from the registry. Deleting an external workflow removes its prefixed key |
| Run history list/summaries | `sourceBindingId` filter + partition (above); summary DTOs carry binding/source/alias |
| Archive (single workflow) | `archiveWorkflow(..., sourceBindingId?)`; explicit binding only |
| Probe pruning | Bindings-aware optional param |
| Triggers (webhook/poll) | **Web/triggers agent**: re-key tables by bindingId; `WorkflowWebhookHooks.afterSave/afterDelete(project, id, opts?: { sourceBindingId? })` now pass the binding selector — hooks must not refresh a built-in trigger from an external save and vice versa. Detach disarm via `onDetachBinding` (wired in `createBrowserApp`, including bundle-retention release in store). |
| Idempotency | Caller fingerprint must include binding + bundle digest (engine agent) |
| Child workflows | Same-source only in v1; `readChildNormalized` takes binding/resolved context (engine agent owns freeze) |
| Legacy `POST /api/projects/:pid/runs` + CLI bare loader | Unchanged project-relative behavior; external starts go through the managed run route / CLI qualified IDs |

## Deferred / owned elsewhere

Bundle snapshot/materialization and execution env (`bundles.ts`, engine):
unchanged by this spec. Managed Git acquisition: deferred; `kind` column and
`WorkflowSourceRecord.kind` admit a later `managed-git` value. Cross-source
child calls: rejected in v1 (child reader only resolves within the parent's
resolved source).

## Authoritative implementation notes (registry/authoring agent, 2026-12-17)

These clarify and supersede any shorthand above. All packages build/typecheck; new
tests: `packages/store/test/workflow-sources.test.ts`,
`packages/api/test/workflow-sources.test.ts`,
`packages/server/test/workflow-sources.test.ts`,
`packages/server/test/workflow-sources-http.test.ts`.

### Core (`@devchestra/core`)

Exports: `WorkflowSourceId`, `WorkflowSourceBindingId`, `BUILT_IN_SOURCE_BINDING_ID`
(`"builtin"`), `BUILT_IN_SOURCE_ALIAS` (`"builtin"`), `SOURCE_MANIFEST_FILE`,
`WORKFLOW_SOURCE_ALIAS_PATTERN`, `isWorkflowSourceAlias(value)`,
`isBuiltInBindingId(value)`, `WorkflowSourceKind`, `ProjectWorkflowSourceKind`,
`WorkflowSourceEditMode`, `WorkflowSourceManifest`, `WorkflowRef`,
`WorkflowRunSourceProvenance`, `formatQualifiedWorkflowId`,
`parseQualifiedWorkflowId`, `workflowGroupKey`, `parseWorkflowGroupKey`.
`parseQualifiedWorkflowId` accepts `alias:bareId` only for a valid non-built-in
alias and `^[a-z0-9-]{1,64}$` bare id. Schema workflow ids remain bare and
unchanged. Group keys: built-in/null/`"builtin"` => bare id; external =>
`<bindingId>:<bareId>`.

### Store exact behavior

- `workflowSources.register({canonicalRoot,name?,id?})`: active root is unique;
  re-register same active root returns the same id and updates name only when
  supplied; removed root revives the same stable id. `list()` returns active
  rows; `get(id)` returns removed rows too (`removedAt` set).
- `relink({sourceId,canonicalRoot})`: preserves source id and all bindings,
  rejects active-root collision with `E_CONFLICT`, bumps `layoutRevision` on
  every active binding of that source.
- `remove(sourceId)`: soft-removes (`removedAt`) and refuses with `E_CONFLICT`
  while any active (`detached_at IS NULL`) binding references it. Detached
  bindings do not block removal.
- `attach({projectId,sourceId,alias,editMode?,enabled?})`: alias validated via
  `isWorkflowSourceAlias` (reserved `builtin`, lowercase slug, max 63);
  uniqueness per project among active external bindings; one active pair
  `(project, source)`; lazily creates the project's built-in binding. New
  external binding `isDefault=false`.
- `updateBinding({projectId,bindingId,alias?,enabled?,editMode?,isDefault?})`:
  built-in rejects alias/editMode/enabled mutations with `E_CONFLICT`;
  `isDefault:false` on the currently default binding (built-in or external)
  is `E_CONFLICT` (use another binding's `isDefault:true` to switch);
  `isDefault:true` clears all other defaults in that project in the same tx.
  Every successful update bumps `layoutRevision`.
- `detach(projectId,bindingId)`: soft-deletes (`detachedAt`), never for
  built-in (`E_CONFLICT`). If it was default, restores the built-in row as
  default (creating the built-in row if missing); re-attach same source mints
  a new stable binding id.
- `projects.remove` detaches active external bindings (rows retained), keeps
  the built-in row, and restores built-in `isDefault=1` for re-registration.
- Runs: `CreateRunInput.source` writes the six nullable provenance columns in
  the insert transaction. `sourceBindingId` must exist and belong to the run's
  project; detached binding rows are accepted by store (pre-run child
  inheritance), service resolution rejects detached for new starts.
- Filters/archive/prune: omitted `sourceBindingId` = legacy all-bindings
  behavior (and legacy cursor fingerprint byte-for-byte). Explicit built-in
  spellings (`null`, `""`, `"builtin"`) **and the project's built-in binding
  row id** match legacy NULL plus built-in row id and never external rows;
  explicit external id matches that column. Explicit selector is included in
  the run-list cursor fingerprint (built-in spellings normalize to one value),
  so a cursor cannot be reused across selectors. `archiveWorkflow` /
  `pruneProbeRuns` take optional trailing binding selector with the same
  semantics. `workflowSummaries` partitions by `(binding, workflowId)`.
- Migration 0016 adds `workflow_sources` / `project_workflow_sources` and six
  nullable run provenance columns; 0017 bundles, 0018 trigger identity.

### `WorkflowSourceService` edge behavior

- `canonicalSourceRoot` = realpath of existing absolute directory; rejects
  overlap (equal/ancestor/descendant) with canonical `dataDir` (`E_FORBIDDEN`).
- `readSourceManifest`: missing => `null`; manifest must be a regular O_NOFOLLOW
  file, nlink 1, <=256 KiB; strict keys/version, clean relative POSIX paths
  <=512 chars, no `.git` segment, no exact/case-colliding `bundlePaths`, at most
  64 bundle paths, `workflowsDir` != `.` and covered by a bundle path; existing
  segments must be real non-symlink contained entries and `workflowsDir` must
  be a directory if present (other bundle paths may be files/dirs; missing
  paths allowed at registration and fail capture). Invalid manifest errors are
  `E_VALIDATION`/`E_FORBIDDEN_PATH`/`E_PAYLOAD_TOO_LARGE`.
- `registerLocalSource` / `relinkSource` validate `readSourceManifest` before
  persisting; `name` defaults to basename, but re-registering an existing root
  without `name` preserves its existing label.
- `resolve(project, selector)`: omitted/null/`""`/`"builtin"` => built-in with
  real built-in row id when present (`bindingId`), `root` = canonical project
  root, legacy `.devchestra/workflows`, `editable` = !missing. External binding
  must be active and in that project (`E_NOT_FOUND` otherwise); returns
  canonical source root, manifest layout, actual alias/source/binding IDs,
  `missing` without throwing when source root disappeared; invalid manifest
  throws validation/forbidden error. `editable = editMode==="editable" &&
  enabled && !missing` (enabled reflected separately too).
- Read/write matrix enforced in `ManagedWorkflowService`: disabled binding =>
  `get`/`list` allowed; `create`/`save`/`remove`/`run`/`readChildNormalized`/
  `validate` => `E_CONFLICT`. Read-only binding => `create`/`save`/`remove` =>
  `E_FORBIDDEN`; reads, validate, run, child read allowed. Missing source =>
  `list`/`get`/`create`/`save`/`remove`/`run`/`child` => `E_CONFLICT`; source
  health endpoints still return `missing` view. Unknown/detached/cross-project
  binding => `E_NOT_FOUND` (no cross-project oracle).
- `getBinding(projectId,"builtin")` (sentinel) returns the project's built-in
  row; `getBinding` accepts actual binding id; `updateBinding` likewise maps
  sentinel. `detachFromProject` invokes `onDetachBinding({binding,resolved,
  workflowIds})` before commit; throwing aborts detach. `exclusive` locks the
  canonical source root (`resolved.root`), shared by all attached projects.
- `WorkflowSourceService` dependencies also include optional `workflowBundles`
  and `onDetachBinding`; browser default composition wires detach to disarm
  webhook and polling triggers for the binding before detaching (and passes the
  service as trigger source resolver).

### Managed workflow service/authoring exacts

- Built-in `WorkflowListItemView`/`WorkflowDocumentView`/`RunWorkflowSnapshot`
  normalize `sourceBindingId`, `workflowSourceId`, `sourceAlias` to `null`
  (even when registry yields a built-in binding row id), with `sourceKind:
  "builtin"` and `editMode: "editable"`. External views return actual binding
  id, source id, alias, kind `local-checkout`, and binding editMode. This
  matches the UI's null-means-builtin convention.
- `relativeFile`/`workflowFile`/`workflowRelativePath` are relative to the
  selected source root (legacy built-in `.devchestra/workflows/<id>.json`).
- External manifest promptFile validation/normalization sets
  `allowSourcePromptPaths` for both `validateWorkflow` and `normalizeWorkflow`;
  `run`/`readChildNormalized` inline `promptFile` from source root via
  `readSourcePromptFile` (clean relative, contained, non-symlink/hardlink,
  <=1 MiB). Built-in keeps legacy `E_NOT_SUPPORTED` on managed run/child when
  promptFile present.
- `listPage` throws missing-source `E_CONFLICT` when source root is missing
  (same as get); absent workflows dir inside a present source returns empty
  list until create.

### HTTP + client exacts (all session+CSRF protected)

Routes from the table above, plus:
- `POST /api/projects/:pid/workflows/:wid/runs` with optional
  `?sourceBindingId=`: external source freezes declared bundle via
  `WorkflowBundleService.prepareExecution` (publishing canonical bundle and
  storing bundle reference when query port exposes `workflowBundles`), rejects
  if frozen root bytes differ from the ETag-checked file (`E_CONFLICT`), then
  calls `controller.startRun` with normalized staged snapshot/raw plus
  `sourceBindingId`, `workflowSourceId`, `workflowRelativePath`, `sourceAlias`,
  `sourceProvenance = {sourceBindingId, workflowId, workflowSourceId,
  sourceAlias, bundleDigest, executionRevision, layoutVersion,
  workflowRelativePath}` and `workflowDependencies` (bare-id transitive staged
  map). Built-in route sends no provenance fields.
  CLI `controllerFor.startRun` now passes `sourceProvenance`,
  `workflowDependencies`, and matching `sourceBindingId` to `engine.launch`,
  and mixes binding/digest/revision into the idempotency fingerprint.
- `POST /api/projects/:pid/workflows/:wid/archive-runs?sourceBindingId=`
  (optional; omitted = legacy all bindings; explicit binding/sentinel scoped).
- `GET /api/projects/:pid/run-summaries?sourceBindingId=` and
  `GET /api/runs?sourceBindingId=` filter accordingly.
- Browser composition default `workflowSourceService` is created over
  `store.workflowSources` + `store.workflowBundles`, wired into
  `ManagedWorkflowService`, workflow routes, WebhookService and PollService;
  absent registry => source routes 501 and built-in only.
- `WorkflowWebhookHooks.afterSave/afterDelete(project, workflowId,
  opts?: { sourceBindingId?: string | null })`; both WebhookService and
  PollService take that same options object and routes pass it (undefined
  built-in). Saving in one source never refreshes another source's armed
  trigger revision.

`@devchestra/api` `ApiClient` exact additions:
`WorkflowSourceOptions { sourceBindingId?: string }` accepted by
`listWorkflows(query, options)`, `createWorkflow`, `getWorkflow`,
`saveWorkflow`, `deleteWorkflow`, `validateWorkflow`, `startWorkflowRun`;
`listRuns({sourceBindingId})`; `projectRunSummaries(projectId,
{sourceBindingId})`; `archiveWorkflowRuns(projectId, workflowId,
{sourceBindingId})`; source methods `registerWorkflowSource(body)`,
`listWorkflowSources()`, `getWorkflowSource(id)`, `relinkWorkflowSource(id,
{path})`, `removeWorkflowSource(id)`, `listProjectWorkflowSources(pid)`,
`attachWorkflowSource(pid,{sourceId,alias,editMode?,enabled?})`,
`getProjectWorkflowSource(pid,bindingId)`,
`updateProjectWorkflowSource(pid,bindingId,{alias?,enabled?,editMode?,
isDefault?})`, `detachWorkflowSource(pid,bindingId)`.

Schema DTO note: manifest DTO rejects `.git`, duplicate/case-colliding bundle
paths, uncovered workflowsDir, path >512; built-in source fields may be null.

### CLI parity

See `docs/plans/workflow-source-cli-parity.md` for operation-by-operation
CLI/UI/API mapping and remaining gaps. Registry/API support is complete for
aliases, editability, enabled/default, relink, attach, detach, source
remove/list/show, source-aware authoring/validation/delete, groups membership
keys, run list/show provenance, workflow archive-runs, and run summaries. CLI
offline management commands consume the same `WorkflowSourceService`; agent
CLI workflow/run/trigger commands consume the same API client/routes.
