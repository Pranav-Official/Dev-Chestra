# External workflow sources — UI + trigger contract

Status: implemented by the UI/triggers agent on `feat/external-workflow-sources`
(2026-12-17). Companion documents:
`workflow-source-registry-contract.md` (registry/authoring),
`workflow-source-execution-contract.md` (bundles/engine/run provenance), and
`workflow-source-cli-parity.md` (CLI parity checklist). Scope is local
checkouts first; managed Git is deferred.

Core identity rule: bare workflow IDs/routes/commands always address the
built-in project source. External workflows are addressed by the explicit
`sourceBindingId` selector (`?sourceBindingId=<bindingId>` in HTTP/UI routes),
never by searching attached sources. The human CLI address `alias:workflowId`
is presentation only; a schema workflow `id` stays bare.

## UI surfaces and actions

### Project settings → Workflow sources

- Routes: `/p/:pid/settings/sources` (project-scoped); `/settings/sources`
  shows a note directing the user to open a project. Nav entry is in
  `SETTINGS_SECTIONS` as `sources` ("Workflow sources"), after Execution.
- Component: `apps/web/src/pages/settings/WorkflowSourcesPanel.tsx`.
- Data: `useProjectWorkflowSources(pid)` (`GET /api/projects/:pid/workflow-sources`)
  and `useWorkflowSources()` (`GET /api/workflow-sources`).
- Attached sources list (built-in first):
  - Shows source label/alias, health (`ok`, `missing`, `invalid-manifest`,
    `missing-workflows-dir`), canonical root, workflows directory, default
    destination badge, enabled/disabled state, and edit mode.
  - Built-in project source cannot be detached and has no alias edit control.
  - Alias edit (`PATCH .../workflow-sources/:bindingId {alias}`) with project-
    local slug validation (`^[a-z0-9][a-z0-9-]{0,62}$`, `builtin` reserved).
  - Edit mode select (`editable` / `read-only`) and enabled checkbox
    (`PATCH ... {editMode}` / `{enabled}`).
  - "Set as default" (`PATCH ... {isDefault:true}`); default destination is
    used by the New workflow dialog preselection.
  - "Relink" opens a dialog with a checkout path (`PUT
    /api/workflow-sources/:sourceId/relink {path}`); source ID, bindings and
    historical provenance remain stable.
  - "Detach" opens a confirmation explaining that armed webhook/polling
    triggers are disarmed, new manual starts through the binding are blocked,
    accepted/running work keeps its frozen bundle, and source files are
    untouched (`DELETE /api/projects/:pid/workflow-sources/:bindingId`).
  - Missing/invalid health states show recovery copy and still offer Relink.
- Register folder and attach: path, optional source name, project-local alias,
  edit mode, enabled (`POST /api/workflow-sources` then `POST
  /api/projects/:pid/workflow-sources`). Registration only validates layout and
  manifest; it never executes source code, installs dependencies, or imports
  agent settings/credentials/MCP config.
- Attach existing source: select a registered source + alias/editMode/enabled
  (`POST /api/projects/:pid/workflow-sources`). Unattached registered sources
  can be reused by multiple projects.
- Registered sources list: shows health/root for every source, Relink and
  Remove source (`DELETE /api/workflow-sources/:sourceId`, 409 while any active
  binding references it).
- Every mutation invalidates project bindings, workflows, groups and armed
  trigger queries; detach additionally invalidates run queries.
- No UI-only action exists: every control maps directly to the HTTP route and
  `@devchestra/api` client method in `workflow-source-cli-parity.md`.

### Workflow library, creation and navigation

- Workflow library `/p/:pid/workflows` fetches every active binding from
  `GET /api/projects/:pid/workflow-sources`.
- Selector: `Filter by workflow source` (`All sources`, `Project`, each
  external alias; values are `all`, `builtin`, or binding id). Filtering is
  client-side; the unfiltered query fetches each binding through
  `workflowApi.list(..., { sourceBindingId })`.
- Source-aware cards show `workflow-source-label` (`Project` or alias), an
  optional `Read-only` pill, source-relative file path, validation summary, and
  link to `/p/:pid/w/:wid` for built-in or
  `/p/:pid/w/:wid?sourceBindingId=<bindingId>` for external.
- Row actions:
  - Duplicate: reads and creates in the same source (`getWorkflow/createWorkflow`
    with `sourceBindingId`), scoped non-colliding copy ID within that source;
    disabled for read-only sources.
  - Export JSON: source-aware read.
  - Delete workflow: source-aware ETag delete; disabled for read-only sources;
    group membership key `<bindingId>:<workflowId>` removed on external delete.
  - Move to group: membership key `workflowGroupKey({sourceBindingId,workflowId})`
    (bare built-in ID; `<bindingId>:<workflowId>` external) so two sources with
    the same workflow ID never merge presentation state. Sidebar/library reads
    the same keys.
- New/Import dialog (`CreateWorkflowDialog`):
  - `Workflow source destination` select lists enabled, editable bindings
    (`Project (built-in source)` or `<alias> · editable`); defaults to the
    source filter passed from the library, otherwise the binding selected by
    `isDefault`, otherwise built-in.
  - Creation calls `createWorkflow` without a selector for built-in (legacy
    call shape) and with `{sourceBindingId}` for external; group membership uses
    the created document's source key.
- Sidebar and Command Palette list all active-source workflows, label external
  items with the source alias, link with `sourceBindingId`, and group by the
  compound key. Sidebar falls back to built-in when the source list endpoint is
  unavailable.
- Project runs `/p/:pid/runs`:
  - Workflow filter options are source-qualified (`alias:name` for external,
    bare name for built-in) and selecting one sets both `workflow` and
    `sourceBindingId` query params; `listRuns` receives `sourceBindingId`.
  - Run rows show the historical source alias/external label when present.
  - Archive completed runs uses `POST .../workflows/:wid/archive-runs?sourceBindingId=`
    (built-in uses legacy no-selector call).
- Run detail `RunSummaryPanel` shows `Workflow source` provenance:
  historical alias + binding ID, workflow source ID, source-relative path,
  execution revision (`sourceSnapshotId`), and bundle digest when present.
  Provenance stays visible after alias changes, detach or source removal.

### Editor and run setup

- Editor route `/p/:pid/w/:wid?sourceBindingId=<bindingId>` passes the source
  selector to `useWorkflowDocument` (query key includes selector) and to every
  editor API call: `getWorkflow` reload/overwrite, `saveWorkflow` (inside save
  input), `validateWorkflow`, and `startWorkflowRun` (in run options with the
  idempotency key).
- Visible save destination (`editor-save-destination`): editability pill
  (`Editable` / `Read-only`), source/alias label, and relative workflow file
  path. Disabled bindings show that they are disabled for the project.
- Read-only behavior: read-only sources, disabled bindings, and missing-source
  state show `readonly-source-banner`; canvas is read-only, node palette is
  hidden, metadata inputs are read-only, inspector controls are disabled via a
  disabled fieldset, Save is disabled and autosave is prevented. Running a
  saved read-only workflow remains available; disabled bindings block Run with
  an explanatory reason.
- Editor triggers (`webhook` and `poll` controls) pass `sourceBindingId` to
  every status/arm/disarm/rotate/refresh/probe call and query key; built-in
  calls keep their legacy argument shapes. Source changes invalidate the
  source-specific trigger query.
- Run dialog (`RunDialog`) review displays a `Workflow source` section
  (`run-source-review`) alongside the execution workspace: source label/kind
  (`Project` or `Local checkout`), read-only badge when applicable, workflow
  relative file, and the saved revision ETag (updated by `onPrepare`). Start
  sends `{params, etag, workspace}` to
  `POST /api/projects/:pid/workflows/:wid/runs?sourceBindingId=` when external.
- Run setup keeps the product workspace separate from the workflow source:
  workspace selection remains project root / new worktree / existing worktree;
  source identity is never substituted for execution cwd.

## Trigger identity, freezing and lifecycle

### HTTP/API selectors

- All trigger routes accept optional `?sourceBindingId=<bindingId>` (validated
  1..128 chars):
  - `GET/POST /api/projects/:pid/workflows/:wid/webhook[/arm|disarm|rotate|refresh]`
  - `GET/POST /api/projects/:pid/workflows/:wid/polling[/arm|disarm|refresh|probe-now]`
  - `GET /api/projects/:pid/workflows/:wid` and trigger `GET /status` return
    `sourceBindingId` for the trigger's binding.
- Omitted/null/`"builtin"` selects built-in. Unknown, detached, or other-
  project bindings are `E_NOT_FOUND` (no cross-project oracle).
- `@devchestra/api` workflow client trigger methods accept
  `WorkflowSourceOptions { sourceBindingId? }` and pass it as the query param.
  `ApiClient` also sends `sourceBindingId` for `listRuns`,
  `projectRunSummaries`, and `archiveWorkflowRuns` options.
- Trigger status responses expose asset revision metadata for CLI/UI:
  `armedRevision`, `bundleDigest`, `executionRevision` (nullable; null for
  built-in/legacy arms). Trigger list items in `/api/triggers/armed` include
  `armedRevision`, `bundleDigest`, `executionRevision` and `sourceBindingId`.

### Store/migration and refresh semantics

- Migration `0018_trigger_source_identity.sql` keys `workflow_triggers` and
  `workflow_pollers` by `(project_id, source_binding_id, workflow_id)` with
  `source_binding_id NULL` = built-in, and stores armed bundle digest,
  execution revision, and provenance JSON. Existing rows backfill NULL and
  behave as legacy built-in rows.
- Delivery claims, poll dedupe claims and probe pruning are scoped by trigger
  row/poller ID and source; webhook external delivery fingerprints hash the
  armed execution revision with the body digest so a changed bundle cannot
  replay onto an old run.
- Arm/refresh for an external binding calls the shared bundle service
  (`prepareArmed`/`prepareExecution`): root workflow, transitive same-source
  children, declared scripts/prompts/resources are captured from one staged
  snapshot. The published canonical bundle is content-addressed by digest and
  `executionRevision` hashes bundle digest + root workflow hash + layout.
  Script-only edits therefore change the refreshed revision while an existing
  armed row keeps its old snapshot, child bundle, and provenance.
- Status staleness for external triggers re-captures without publishing and
  compares the combined revision; it never mutates the armed row.
- Failed refresh (invalid/deleted/missing source, capture failure, CAS race)
  records `refreshError` on the trigger and keeps the previous armed revision,
  snapshot, bundle, digest, provenance, and retention. Retry after fixing the
  source clears the error.
- Successful refresh uses compare-and-swap on the expected armed revision,
  retains the new digest, and releases the previous trigger retention only
  after the row update commits. Re-arm follows the same retain/release rule.
- Armed webhook deliveries and polling ticks/dispatch use the stored armed
  snapshot, frozen child dependencies, and `TriggerSourceProvenance` /
  `PollSourceProvenance` (`sourceBindingId`, `workflowId`, `workflowSourceId`,
  `sourceAlias`, `bundleDigest`, `executionRevision`, `layoutVersion`,
  `workflowRelativePath`). They never read or re-freeze the live checkout.
- `probe-now` for an external source prepares and publishes the saved
  workflow's staged bundle and probes with its provenance; it never probes
  from the live checkout without a frozen bundle.
- Manual editor runs through the managed run route prepare a frozen bundle,
  pass provenance + dependencies, and reject the run with `E_CONFLICT` if the
  source changed between ETag read and capture.

### Detach, retention and cleanup

- `WorkflowSourceService.detachFromProject` invokes `onDetachBinding` before
  the binding commit. The browser app default source service disarms both the
  webhook and polling triggers for that binding in that callback, so detach is
  atomic with trigger disarm (a throwing hook aborts detach).
- Detach sets trigger `armed=0`, clears due scheduling for external pollers,
  and releases the disarmed trigger/poller armed-bundle retention rows. Rows and
  claims may remain for dedupe/history, and new arm/status/run calls through
  the detached binding fail with `E_NOT_FOUND`.
- Already accepted queued/running/paused runs and poll-probe runs retain their
  own `source_bundle_digest` provenance; canonical bundle GC (`referencedBundleDigests`)
  includes all run provenance digests plus explicit armed trigger/poller
  retentions, so accepted work can complete/resume and never has its bundle
  removed under it.
- Individual disarm and trigger/poller deletion also release that owner's
  retention; auto-disarm after poll failures releases poll retention. A run
  accepted before disarm/detach still retains its own digest reference.
- No dispatch/resume path rebuilds a bundle from the live source under an old
  digest; engine materialization verifies canonical bytes and fails explicitly
  on missing/corrupt bundles.

## CLI parity requirement (coordinate with CLI agent)

All UI actions map to CLI equivalents under `packages/cli`; the shared parity
checklist is `workflow-source-cli-parity.md`. Required trigger parity:

- `devchestra trigger list --json` includes source-qualified armed items with
  `sourceBindingId` and asset revision metadata
  (`armedRevision`, `bundleDigest`, `executionRevision`).
- `devchestra webhook status|arm|disarm|rotate|refresh <workflow|alias:workflow>
  --project <dir> [--source <alias|bindingId>] --json` resolves `--source` to an
  explicit binding id and sends `?sourceBindingId=`, preserving legacy no-flag
  built-in behavior for bare workflow IDs.
- `devchestra poll status|arm|disarm|refresh|probe <workflow|alias:workflow>
  --project <dir> [--source <alias|bindingId>] [--interval <secs>] --json` does
  the same for polling, including `probe` (`probe-now`).
- `devchestra workflow list/show/get/create/update/save/delete/validate/archive-runs`
  and `run start/list/show` accept qualified `alias:workflowId` or `--source`
  and emit source fields/provenance in JSON; `project run-summaries --source`
  mirrors the UI history summaries.
- Help output and tests must cover source selectors, JSON shapes and source-
  qualified id isolation. No CLI command may resolve a bare ID by searching
  attached sources.

## Verification and known gaps

- Covered by `packages/server/test/workflow-source-triggers.test.ts`
  (external webhook/poll arm, script+child refresh, failed-refresh preservation,
  old-revision delivery/probe before refresh, source-qualified history,
  detach disarm/block, run retention/GC), plus existing store/server trigger
  suites, `apps/web/test/workflow-sources-panel.test.tsx`,
  `apps/web/test/source-aware-ui.test.tsx`, and browser evidence in
  `docs/plans/workflow-source-ui-evidence.md`.
- Known deliberate gaps: managed Git acquisition is deferred; cross-source
  child workflow calls are rejected in v1; there is no dedicated source rename
  PATCH (re-register same canonical path with a new `name` updates the label);
  detached binding rows are retained in SQLite for provenance but not listed
  over HTTP; browser UI does not expose a detached-source history browser.
