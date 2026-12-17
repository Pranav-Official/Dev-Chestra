# External workflow sources — execution & bundle contract (Agent 2 → Agent 3 / Agent 1)

Status: implemented by the execution agent on `feat/external-workflow-sources`.
Source of truth for frozen execution. Registry (source/binding CRUD + authoring
API) is Agent 1's; UI + trigger lifecycle integration is Agent 3's. This file
defines the narrow ports both must consume. If Agent 1's registry contract
(`docs/plans/workflow-source-registry-contract.md`) names different store
tables, only the registry rows differ — everything below is keyed by the
stable `sourceBindingId` + bare `workflowId` compound identity.

## Identities

- Bare workflow IDs (`^[a-z0-9-]{1,64}$`, unchanged) always mean the built-in
  project source. Never search attached sources for a bare ID.
- External workflows are addressed by compound identity
  `(sourceBindingId, workflowId)`. `sourceBindingId` is an explicit stable
  opaque string; it is never encoded into the workflow ID and the ID regex is
  not relaxed.
- Human CLI address: `alias:workflowId` (alias is project-local). CLI resolves
  the alias to a binding before launch; the engine/store never parse aliases
  except the child-call guard below.
- Built-in binding id: `builtin:<projectId>` (exported helper
  - Built-in binding: a real registry row per project (kind `builtin`), created
  lazily by `projects.ensure`; sentinel `"builtin"` names it pre-registry.
  Legacy runs have NULL provenance columns and read as built-in.

## Store additions (`packages/store`, migrations `0016`/`0017`/`0018`)

- Migration `0016_workflow_sources.sql` (registry agent) owns
  `workflow_sources`, `project_workflow_sources`, and the nullable provenance
  columns on `runs` (`source_binding_id`, `workflow_source_id`,
  `workflow_relative_path`, `source_alias`, `source_bundle_digest`,
  `source_snapshot_id`; `snapshot_id` holds the execution revision).
- Migration `0017_workflow_source_bundles.sql` owns:
  - `workflow_source_bundles(digest PK, execution_revision, manifest_json,
    created_at)` — content-addressed canonical bundle registry. One captured
    source digest can back multiple root workflows; `put` updates the stored
    `execution_revision` when a different root launches from the same digest
    (per-run provenance/trigger rows retain their own execution revision).
  - `workflow_bundle_retentions(digest, owner_kind, owner_id, created_at,
    PK(digest, owner_kind, owner_id))` — trigger/poller retentions.
- Migration `0018_trigger_source_identity.sql` (UI/triggers agent) rebuilds
  webhook/poller tables keyed by source and stores armed digest/revision/
  provenance.
- `store.workflowBundles` exposes
  put/get/list/retain/release/referencedDigests/remove; `referencedDigests`
  unions run provenance digests plus explicit trigger/poller retentions.

`CreateRunInput.source?: WorkflowRunSourceProvenance` (core type) is written
in the same transaction as the run insert (and child creation); the engine
maps `executionRevision` into the `snapshotId`/`source_snapshot_id` column.
`RunRecord`/`RunSummary` expose the provenance columns and
`RunListFilters.sourceBindingId` filters by binding so duplicate bare IDs
in different sources never merge.

## Engine additions (`packages/engine/src/types.ts`, `freeze.ts`, `context.ts`)

```ts
export interface RunSourceProvenanceInput {
  bindingId: string; sourceId?: string | null; workflowId: string;
  alias?: string | null; bundleDigest?: string | null;
  executionRevision?: string | null; layoutVersion?: number;
  workflowRelPath?: string | null;
}
export interface WorkflowAssetPort {          // implemented in server, wired by CLI composition
  materialize(req: { bundleDigest: string; runId: string; dataDir: string }):
    Promise<Result<{ workflowDir: string; runDataDir: string }, DevChestraError>>;
  verify?(req: { bundleDigest: string; workflowDir: string }):
    Promise<Result<true, DevChestraError>>;
}
export interface StartRunInput {
  sourceBindingId?: string;                    // explicit selector; must match sourceProvenance.bindingId
  sourceProvenance?: RunSourceProvenanceInput;
  // existing: workflowDependencies?: Record<string, unknown>
}
export interface WorkflowResolver {
  resolve(projectId: string, workflowId: string,
          context?: { sourceBindingId?: string; bundleDigest?: string; alias?: string | null }):
    Promise<Result<ResolvedChildWorkflow, DevChestraError>>;
}
```

Rules enforced by the engine:

- External launch (`sourceProvenance` with non-null `bundleDigest`) requires
  `executionRevision`; script-only edits change it (see bundle digest below).
  `workflowHash` is preserved separately on the run.
- Idempotency: when provenance is present the engine mixes
  `{bindingId, bundleDigest, executionRevision, workflowId}` into the
  fingerprint before the store claim, so reusing a key with a different
  source/revision conflicts and an exact replay returns the original run.
  Legacy calls (no provenance) keep the old fingerprint byte-for-byte.
- `freezeWorkflowBundle` accepts `sourceBindingId`/`sourceAlias`. Schema
  validation keeps child `workflowId` to bare IDs (workspace/child ID regex
  is never relaxed), so cross-source calls such as `other:child` are rejected
  at validation/prepare time. The canonical walker still defensively parses
  `<alias>:<bareId>` and accepts it only when it names the parent's own alias
  (same source); any other qualifier is rejected. The cycle/depth/count walker
  is unchanged and always receives the source context.
- Child runs created by `exec-workflow` inherit the parent's provenance
  (binding/source/bundleDigest/executionRevision/layout) with the child's
  `workflowId`, in the same store transaction as run+bundle+link. Children
  never re-resolve from the live checkout.
- Runtime env (merged after `buildChildEnv` filtering, for shell nodes, agent
  processes and the gateway shell scope alike):
  `DEVCHESTRA_WORKSPACE_DIR` (selected product workspace for this node),
  `DEVCHESTRA_WORKFLOW_DIR` (per-run materialized frozen bundle; unset for
  legacy built-in runs, which keep their legacy workflow env),
  `DEVCHESTRA_RUN_DATA_DIR` (`<dataDir>/runs/<runId>/data`, created for every
  run). The engine verifies the materialized bundle before every node
  dispatch in addition to launch/resume preparation.
  Agent requests also get the workflow dir in `permissions.extraReadDirs`;
  shell policy matching/quoting is not widened.
- Resume/queued dispatch: the engine materializes + integrity-verifies the
  recorded bundle from the retained canonical copy before any node runs. A
  missing/corrupt bundle fails the run explicitly; it is never rebuilt from
  the live source under an old digest.

`ProbePollInput` gains optional `sourceProvenance` + `sourceBindingId` so an
armed poll probe runs from its armed bundle.

## Bundle service (`packages/server/src/workflow-sources/bundles.ts`)

```ts
export interface SourceLayout { kind: "manifest" | "builtin-convention"; version: 1;
  workflowsDir: string; bundlePaths: string[]; }
export interface BundleFileEntry { path: string; sha256: string; bytes: number; mode: number; executable: boolean }
export interface BundleManifest { layoutVersion: 1; layout: SourceLayout;
  files: BundleFileEntry[]; totalBytes: number; git?: { head: string | null; dirty: boolean | null } }
export interface PreparedWorkflowExecution {
  layout: SourceLayout; manifest: BundleManifest; bundleDigest: string;
  executionRevision: string; workflowHash: string;
  root: { id: string; normalized: PreparedWorkflow; hash: string; text: string; workflowRelPath: string };
  dependencies: Record<string, NormalizedWorkflow>;   // staged, transitive, bare-id keyed
  provenance: RunSourceProvenanceInput;               // binding/source filled by caller when known
  resolver(projectId, workflowId, ctx?): Promise<Result<ResolvedChildWorkflow>>; // staged-bytes only
}
export class WorkflowBundleService {
  constructor(deps: { dataDir: string; store?: WorkflowBundleStorePort; limits?: BundleLimits });
  captureSource(sourceRoot: string, opts?: { layout?: SourceLayout }): Promise<CapturedSource>;
  publishBundle(captured: CapturedSource): Promise<{ bundleDigest: string; dir: string }>;
  prepareExecution(input: {
    sourceRoot: string; workflowId: string; alias?: string | null;
    bindingId?: string; sourceId?: string | null; projectKind: "git" | "folder";
  }): Promise<PreparedWorkflowExecution>;
  materializeRunBundle(bundleDigest: string, runId: string): Promise<{ workflowDir: string; runDataDir: string }>;
  verifyRunBundle(bundleDigest: string, workflowDir: string): Promise<true>;
  assetPort(): WorkflowAssetPort;                // engine-facing port
  collectGarbage(opts?: { dryRun?: boolean }): Promise<{ removed: string[]; retained: string[] }>;
}
export function parseSourceManifest(bytes: Buffer): SourceLayout; // devchestra-source.json
export function executionRevisionFor(input: { bundleDigest: string; rootWorkflowHash: string; layoutVersion: number }): string;
```

Capture rules: manifest `devchestra-source.json` declares `workflowsDir` +
`bundlePaths`; without a manifest the layout is `.devchestra/workflows` only
(scripts/prompts outside it are not silently copied). Every path must be
relative, contained, duplicate/collision-checked; symlinks, hard links,
special files, credential-looking files (`.env*`, `*.pem`, `*.key`,
`id_rsa*`, `credentials*`), nested Git checkouts/submodules and `.git`
entries are excluded/rejected (a manifest may declare `bundlePaths: ["."]`
and `.git` is skipped). Limits: 2000 files, 64 MiB total, 16 MiB per file,
`.git` metadata is read without fsmonitor/hooks and is metadata only; dirty
local bytes are snapshotted as-is. Concurrent edits during capture are
detected by a second pass and retried (bounded), then `E_CONFLICT`.
`prepareExecution` also enforces the same 32-definition/8-depth freeze bounds
and cycle detection over staged bytes, and accepts `publish: false` for
trigger staleness checks (capture/digest only, no canonical publish/store row).

Prompts: for manifest sources, `promptFile` is a source-root-relative clean
`.md` path (schema `ValidationContext.allowSourcePromptPaths`; also allows
legacy `<id>.prompts/<name>`); the bundle resolves it from staged bytes
(candidates: exact path, `<workflowsDir>/<path>`, `<id>.prompts/<path>`,
`<id>.prompts/<basename>`, `<workflowsDir>/<id>.prompts/<basename>`,
`prompts/<basename>`, ≤1 MiB) and inlines before normalization for root and
children. Built-in/project workflows keep legacy project-relative semantics
in the CLI/server loaders and managed runs still reject `promptFile`.

Canonical bundles live at `<dataDir>/workflow-bundles/<digest>/` (published
atomically via staging dir + rename, read-only files). Per-run copies live at
`<dataDir>/workflow-assets/runs/<runId>/` and are re-verified (and re-copied
from canonical bytes when corrupt) on every materialization.

## Integration instructions (Agent 3: triggers)

1. **Arm/refresh (webhook + poll):** resolve binding → `prepareExecution`.
   Store `bundleDigest` + `executionRevision` with the armed revision
   (extend the trigger revision payloads) and
   `store.workflowBundles.retain(digest, "webhook"|"poll", triggerId)` (CLI wiring landed:
   `freeze.prepareArmed` + `bundles` retention port in webhook/poll wiring;
   trigger rows carry armed digest/revision/provenance via migration 0018).
   The effective trigger revision must hash `executionRevision` in addition
   to definitions, so a script-only edit changes a refreshed revision but
   never an existing armed one. Failed refresh keeps the previous revision.
2. **Delivery/queue launch:** `engine.launch({ ..., snapshot: prepared.root.normalized,
   snapshotRaw: prepared.root.text, workflowDependencies: prepared.dependencies,
   sourceProvenance: prepared.provenance, sourceBindingId })`. Webhook
   delivery claims and poll dedupe stay as-is; include `executionRevision`
   in the delivery fingerprint input so a changed bundle cannot replay onto
   an old run.
3. **Poll probe:** `engine.probe({ ..., sourceProvenance })` — probes run
   from the armed bundle materialized by digest, never the live checkout.
4. **Detach:** disarm triggers for the binding transactionally; accepted
   queued/running/paused runs keep provenance and complete from retained
   canonical bundles. New manual/delivery starts through a disabled/detached
   binding must fail at resolve time.
5. **Lifecycle/GC:** run `collectGarbage` only over digests absent from
   `referencedBundleDigests()` (runs ∪ retentions). Release retentions when
   a trigger is deleted/dis-armed-and-replaced.

## CLI surface (complete parity checklist in `workflow-source-cli-parity.md`)

Offline direct local-store source commands: `workflow-source
register|add|list|show|relink|remove`, `project workflow-source
attach|register-and-attach|show|list|update|detach` (alias/editMode/enabled/
default supported; `--json` summary output).
Server-backed source-aware commands: `workflow
list|show|get|validate|create|update|save|delete|duplicate|archive-runs
[--source ALIAS]`; `run start <alias:workflow> [--workspace ...]`;
`run list --source ALIAS`; `project run-summaries --source ALIAS`;
`webhook status|arm|disarm|rotate|refresh`; `poll
status|arm|disarm|refresh|probe`; `trigger list` (see parity doc for syntax).
Embedded no-server start: `devchestra run <alias>:<workflowId> --project <dir>`.
The HTTP managed run route and CLI controller freeze the staged bundle and
pass provenance/dependencies into the engine; the source checkout is never the
execution cwd. Registration/attachment never execute source code.

## Integration status/gaps after CLI parity pass

- Browser default composition wires `onDetachBinding` to disarm webhook/poll
  triggers for the binding and delete their retained bundle refs before detach
  commits; workflow routes pass `{sourceBindingId}` options to both trigger
  services' `afterSave`/`afterDelete`.
- `WorkflowSourceService` registry/authoring owns active-binding views;
  detached rows are history-only with no listing UI/CLI. Source rename is
  re-registering the same root with `--name` (no standalone PATCH).
- Provider read-dir coverage: Claude passes `extraReadDirs` as `--add-dir`;
  Codex fresh supports cliOptions `--add-dir` but Codex resume rejects
  `--add-dir`; OpenCode/Pi have no path sandbox flag. Runtime env and agent
  prompt context always expose the frozen bundle path; provider-specific
  resume directory flags remain an adapter follow-up.
- GC in `WorkflowBundleService.collectGarbage` is conservative: it only removes
  unreferenced registered digests (runs ∪ trigger/poller retentions); orphan
  crash directories without a store row are left for future cleanup leases.
- Offline `workflow-source` commands write the local SQLite store directly (no
  HTTP/server event-bus hints); UI refreshes from SQLite. Keep server-backed
  agent commands for live source-aware operations.
- Real Ani Pro CLI shell-only smoke evidence: `workflow-source-smoke-test.md`.
