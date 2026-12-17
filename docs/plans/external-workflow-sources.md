# External workflow repositories

Status: proposal, not implemented. Based on `main` at `fdcbfc3` (2026-12-17).

## Goal and recommendation

Register a product project and separately attach one or more workflow sources. A source contains workflow JSON, scripts, prompts, and other declared support files. The same source may serve multiple projects. Each run executes against the selected product workspace while reading workflow assets from a frozen source bundle.

Confirmed scope: one workflow repository must be reusable across multiple product projects. The first release uses existing local checkouts, including checkouts of separate Git repositories; managed Git cloning and updates are deferred. Design the source interface to support that later acquisition adapter. Keep the existing in-project `.devchestra/workflows` source as the proposed default.

The central rule is: **project identity, workflow source identity, and execution workspace are distinct.**

## What exists today

- `packages/store/src/projects.ts` registers a project folder and preserves project identity when relinking it.
- `packages/server/src/workflows/io.ts:128` fixes managed storage at `<project>/.devchestra/workflows/<id>.json`. It deliberately rejects symlinks and path escapes; those protections should remain.
- `packages/server/src/workflows/service.ts:119` uses the project as its filesystem root for listing, editing, validating, and starting workflows. Saves use ETags and project locks.
- `packages/cli/src/workflow.ts:87` and `packages/server/src/browser/workflow.ts` have additional project-relative loaders. CLI and legacy browser loading can inline prompt files, while managed and managed-child runs currently reject `promptFile`.
- `packages/workspaces` already selects the project folder, an existing product worktree, or a new product worktree. It persists directory identity and validates it on recovery.
- `packages/engine/src/exec-shell.ts:74` uses the acquired workspace as shell cwd. Agent execution also acquires that workspace. Preserve this behavior.
- `packages/engine/src/freeze.ts:39` freezes transitive child definitions with cycle, count, and depth checks. Resolution currently accepts only `(projectId, workflowId)`.
- `packages/engine/src/exec-workflow.ts:318` makes child runs inherit the prepared product workspace. Its atomic child creation must also inherit source provenance and bundle references.
- Webhook and polling services freeze root/child definitions when armed. Their revisions currently hash definitions, not supporting scripts.
- Project registration seeds model settings and starter workflows. Groups, archive actions, triggers, run queries, editor routes, and UI state also assume project-scoped bare workflow IDs.

Changing only the workflow-directory path would leave scripts mutable, child resolution incorrect, identity collisions possible, and trigger revisions incomplete.

## User experience

Proposed commands below are new syntax, not commands available today:

```sh
devchestra project add /work/product --no-starters
devchestra workflow-source add /work/team-automation --name team
devchestra project workflow-source attach team --project /work/product --alias automation
devchestra workflow list --project /work/product
devchestra run start automation:review --project /work/product --workspace new-worktree
```

The UI adds “Workflow sources” to project settings: attach an existing source or register a folder, choose an alias, see health and editability, relink a moved checkout, detach, and explicitly set a default destination for newly created workflows. Registration and attachment do not execute source code.

Workflow cards display the source. Run setup displays both the workflow source/revision and the product workspace. The editor shows where Save writes. Run details retain bundle hash and source provenance even after a source is detached or removed.

Existing bare IDs continue to select the built-in project source. External workflows always use a source qualifier; never resolve a bare ID by searching sources and taking the first match. This avoids changing existing behavior when someone attaches another repository.

## Registration and identities

Introduce explicit records:

- `WorkflowSource`: stable opaque ID; kind (`local-checkout`, later `managed-git`); canonical local root; health; timestamps. Root relocation preserves the source ID. A local source can be a Git checkout or plain folder.
- `ProjectWorkflowSource`: stable binding ID; project ID; source ID; project-local alias; enabled state; edit mode; source layout/configuration revision. Aliases are unique per project and can change without changing history. The same canonical source can be attached to multiple projects.
- `WorkflowRef`: project binding ID plus workflow ID. Use this compound identity internally; `automation:review` is only a human-facing address.
- `WorkflowSourceSnapshot`: source revision metadata, manifest, byte hashes, total size, bundle digest, and storage reference.
- Run provenance: binding ID, source ID, workflow-relative path, source snapshot ID/digest, and historical alias/location labels. Keep historical records even when registrations are soft-deleted.

Keep workflow JSON `id` unchanged and equal to its filename stem. Do not insert a colon into existing IDs or relax the ID validator to encode identity. Add explicit source/binding fields to API requests and records instead.

Create a reserved built-in binding for each project pointing to its current layout. Backfill old runs/triggers/groups as built-in identities without inventing asset snapshots for past runs. Add nullable provenance for legacy records and keep legacy recovery paths.

Audit every use of `(projectId, workflowId)`: database unique constraints, run/history queries, archive operations, trigger keys, groups, browser routes, editor persistence, caches, idempotency scopes, and workflow-call links. Otherwise two sources containing `review.json` will merge unrelated history.

Store machine-specific absolute paths in SQLite. Optionally export a shareable descriptor containing aliases, layout and repository hints; another machine must explicitly resolve local paths. Do not require a committed product-side config file for this feature, and do not store credentials in descriptors.

## Repository layout and support files

Offer a small versioned source manifest, for example:

```text
team-automation/
  devchestra-source.json
  workflows/
    review.json
    test-and-fix.json
  scripts/
    review.sh
    inspect.mjs
  prompts/
    reviewer.md
  resources/
    review-rules.json
```

```json
{
  "version": 1,
  "workflowsDir": "workflows",
  "bundlePaths": ["workflows", "scripts", "prompts", "resources"]
}
```

The manifest selects the bundle boundary, not arbitrary host paths. Require relative, contained paths; validate manifest size, file count, cumulative byte size, path length, duplicate/case-colliding paths, file types, and executable modes. Exclude `.git`, credential files, and unsupported special files. Initially reject symlinks, submodules, and unresolved Git LFS pointer assets with actionable errors. A later version can define explicit materialization semantics.

Snapshot the entire declared bundle, not just files mentioned by shell nodes: DevChestra cannot discover a script's dynamic imports or relative resource reads. A dependency outside the declared bundle is not frozen and is unsupported as a portable source asset.

Sources without a manifest can use the existing `.devchestra/workflows` convention; attaching one requires an explicit support-file boundary, with workflow files as the minimum. Do not silently copy an entire product repository.

For new manifest-based sources, `promptFile` paths are source-root-relative. Resolve and inline prompts from the staged bundle before normalization, for both root and child workflows and all start paths. Preserve legacy path resolution for existing project workflows. This removes today's CLI/managed discrepancy without silently changing old semantics.

## Run preparation and reproducibility

Use one shared preparation path for editor starts, CLI starts, legacy browser starts, webhook arms/refreshes, and polling arms/refreshes:

1. Resolve the product, binding, source layout and requested workflow. Capture the binding revision and reject stale client ETags/revisions.
2. Stage declared source files in a private directory; compute a deterministic manifest of relative path, bytes/hash, size, and relevant mode. Normalize and resolve all definitions/prompts from these staged bytes, never a mixture of staged and live files.
3. Detect ordinary concurrent edits by checking source state before/after capture and retrying within a bound or returning a conflict. DevChestra locks serialize its own writers; they cannot lock out an external editor. Managed Git snapshots later can read directly from one commit tree.
4. Freeze the transitive graph from that same staged bundle, preserving existing cycle/depth/count limits. Resolve model tiers from the **target product's** effective settings at launch, as today. Validate against the target's Git/folder capabilities, not the source repository's kind.
5. Publish a content-addressed asset bundle atomically. Retain the current normalized workflow hash for graph semantics and add an execution revision covering root definition, child bundle, asset manifest, and layout version. Script-only changes must change this execution revision.
6. Persist the run with immutable definition/asset references before dispatch. Use these references in the idempotency fingerprint. An exact idempotent replay returns the existing run; reusing a key with a different source/execution revision conflicts.
7. Acquire the product workspace through the existing workspace port; materialize the recorded bundle outside the product checkout and expose its path to execution.

A local checkout may contain uncommitted edits: capture the actual declared bytes, record Git HEAD plus dirty metadata when available, and mark the snapshot as local. The content digest is authoritative; a Git commit alone does not describe dirty content. Do not run `git pull`, checkout branches, or discard changes in a user's checkout.

This freezes workflow inputs, not the operating system or all side effects. Product cwd can deliberately remain a mutable existing checkout; new product worktrees retain their current semantics. Interpreters, installed tools, network responses, and undeclared host dependencies remain external inputs.

## Execution contract

Every shell and agent starts in the selected product workspace. Add runtime-owned environment variables after the normal environment filtering:

- `DEVCHESTRA_WORKSPACE_DIR`: actual selected product worktree/folder, including a newly created worktree.
- `DEVCHESTRA_WORKFLOW_DIR`: materialized frozen source bundle for this run.
- `DEVCHESTRA_RUN_DATA_DIR`: run-owned output/scratch location, separate from source assets.

Example shell-node command:

```sh
bash "$DEVCHESTRA_WORKFLOW_DIR/scripts/review.sh" "$DEVCHESTRA_WORKSPACE_DIR"
```

The script inherits product cwd, so `git`, tests, and edits operate on the product. The script can locate its own sibling assets using its script path. Authors should write generated output into the product workspace or run data directory.

Pass these paths consistently to shell nodes, agent adapters, and the gateway exec environment; document the distinction in generated agent context. Review provider filesystem read configuration so selected agents can read the bundle outside cwd. Preserve shell-policy matching and quoting; no automatic policy widening to allow a new script.

Never execute from the live source checkout or a shared writable cache. Materialize separate run copies with read-only file modes, validate integrity before execution/resume, and detect changes before subsequent dispatch. These are integrity guardrails within the existing same-user execution model, not an OS sandbox against hostile scripts.

Keep source assets free of auto-generated writes. Do not automatically install dependencies or execute repository setup hooks. First release supports scripts using already-installed tools and declared resources; future environment/bootstrap support needs its own explicit contract. Bash scripts require Bash; retain existing platform-specific shell behavior and report missing interpreters clearly.

## Child workflows

Unqualified child `workflowId` resolves within the parent's source, at the exact frozen source snapshot. Never fall back to the product's local workflow directory. Make the resolver carry a source snapshot/binding context in addition to project identity.

The initial release supports same-source child calls. Reject cross-source calls explicitly. The internal reference type must still include a source so later cross-source support can key DFS, memoization, cycle checks and bundle maps correctly. Future explicit cross-source calls must resolve only project-attached bindings and freeze every participating source before dispatch.

Child runs inherit the product workspace, source provenance, and bundle reference in the same transaction that creates/links the child. A child must never resnapshot a live checkout. Preserve reference ownership so parent/child cleanup cannot delete assets another run needs.

## Armed triggers, resume, and lifecycle

Arming/refreshing webhook and polling triggers freezes scripts and prompts as well as root/child definitions. Trigger revisions include the asset manifest. Poll probes and delivery runs use the armed bundle, even if the source checkout changes or disappears.

Preserve current refresh hooks where applicable, but rebuild the entire execution bundle on refresh. A script-only edit needs an explicit Refresh action in the first version; show that an armed trigger may be behind the current source. A failed refresh keeps the previous working revision and reports the error. Source fetch/update alone must not change an armed revision.

Queued runs keep the revision selected when accepted. Resume reads persisted references and never re-resolves the source or fetches a branch. A missing/corrupt bundle fails explicitly. It may be restored from retained verified bundle bytes, never recreated from today's source under an old digest.

Detaching a binding blocks new manual starts and new trigger deliveries/probes through that binding and disarms its triggers transactionally. Already accepted queued/running/paused work retains its frozen references and can complete or resume. Removing a source requires detaching or otherwise accounting for all bindings. Relinking changes future source discovery, not past run provenance.

Garbage collection uses references from runs, child runs, armed triggers, and queued deliveries, plus in-progress staging leases. Publish files before committing references, permit cleanup of unreferenced crash leftovers, and never remove a referenced bundle. Start with conservative retention rather than premature aggressive GC.

## Editing and concurrency

Local sources can be editable or read-only. Save writes to the authoring checkout, not the run bundle. Never auto-commit or push. Source moves, missing paths, dirty state and read-only status are visible.

Replace project-only workflow locks with canonical source-root locks so two projects attached to the same checkout cannot overwrite each other's saves. Keep strong file ETags; add a bundle/execution revision check at run/arm time so script-only edits are detected too. For future multi-source capture, acquire locks in stable source-ID order.

Keep workflow groups as project presentation state keyed by binding plus workflow ID; do not move a product's grouping preferences into a shared source accidentally. Starter workflows continue to use the built-in source; external-only registration can skip starters. Product tier mappings, provider credentials, MCP discovery, and permission context remain target-owned. Source repositories do not implicitly contribute agent settings, credentials, or MCP configuration.

## Code organization

Add a shared Node-only source/bundle service under `packages/server/src/workflow-sources` and consume it from the CLI, which already depends on server. This avoids a new package initially and unifies the current loaders. Keep pure reference/manifest contracts in core/schema/api as appropriate.

Inject a narrow bundle preparation/materialization port into the engine; the engine must not import server filesystem services. Extend the canonical freeze walker rather than writing another child traversal. Preserve the dependency direction enforced by `.dependency-cruiser.cjs`.

Expected change areas:

- Store migrations/types: sources, bindings, bundle references, provenance and source-aware query/uniqueness rules.
- Schema/API: manifest, reference, execution revision, source CRUD/attach/relink DTOs and source-aware workflow/start contracts.
- Server: source containment/I/O, snapshot publishing, unified loading, managed workflow routes, groups, project registration, webhook/polling lifecycle.
- CLI composition: source commands, qualified-ID parsing, unified start/child loading, trigger wiring.
- Engine: frozen bundle input/identity, asset port, shell/agent/gateway environment, recovery, child inheritance.
- Web: source management, selectors, editor write destination, revision conflicts, run provenance, grouping and history separation.

## Delivery sequence and acceptance gates

1. **Identity and compatibility foundation.** Add migration/built-in bindings and central reference resolution. Keep existing commands/routes functional. Gate: old projects, history, triggers, worktrees and legacy paused runs behave as before; duplicate workflow IDs across sources remain separate everywhere.
2. **Local registration and authoring.** Register/relink/attach/detach local sources; list/read/save with source locks and ETags; add source manifest validation. Gate: one source attached to two products supports safe concurrent editing and does not mix target settings.
3. **Executable asset bundles.** Unify loading, snapshot assets/prompts/children, add execution revisions and runtime paths, support normal shell/agent runs and durable recovery. Gate: run an external script against a fresh product worktree; edit/delete the source during a paused run; resume still uses the original script and prompt.
4. **Triggers and complete product integration.** Extend webhook/polling freezing, probe execution, queue semantics, refresh, source lifecycle, editor and CLI help. Gate: a script-only edit changes a refreshed trigger revision, never changes an existing armed revision, and failed refresh retains the old bundle. Treat external-source triggers as unavailable until this lands.
5. **Managed remote Git sources, if needed.** Add URL/ref registration, explicit fetch/update, and commit-tree capture through a separate adapter. Use existing Git authentication without storing secrets; support offline cached revisions; impose timeouts and validate protocols/arguments. Do not execute hooks or automatically initialize submodules/install packages. Later add reviewable updates, editable authoring checkouts, and optional cross-source workflow calls.

Phases 1–4 form the complete first release for local checkouts of separate repositories, including reuse of a source across multiple products. Phase 5 is explicitly deferred and changes acquisition, not the project/run model.

## Verification

Use real temporary Git repositories and real filesystem bundles in integration tests, not only mocked path getters. Cover:

- Two products sharing one source; two sources sharing a workflow ID; aliases renamed; project/source relinks; folder products with Git sources and the reverse.
- Product/new/existing-worktree cwd for shell, agent and gateway commands; paths with spaces; shell quoting; missing interpreters; existing platform behavior.
- Root and nested prompt loading; scripts importing sibling assets; script-only revision changes; source edits during capture; oversized bundles; traversal, symlinks, hard links and special files.
- Same-source children inside loops/foreach, existing freeze limits/cycles, frozen child assets, atomic child creation and asset retention.
- Pause/crash/restart, missing/corrupt assets, publication failures, idempotent launch, queue dispatch after source deletion, and orphan cleanup.
- Armed polling probes/webhooks, failed refresh preservation, detach behavior, shared source updates, and GC with active trigger/run references.
- Old API/CLI behavior, built-in starter workflows, tier resolution from the product, source-aware run history/groups/archive, and read-only editor behavior.

Run affected package tests and typechecks first, then repository `check` and the existing workflow end-to-end fixtures for the integrated implementation.

## Confirmed scope and proposed defaults

Confirmed by the user: shared workflow repositories across products; existing local checkouts in the first release; managed Git sources later; CLI parity with the UI is a release requirement.

Every source-management and source-aware workflow, run, group/history and trigger operation exposed in the UI must have a CLI equivalent. Maintain an explicit action-to-command checklist, propagate source selection consistently, and cover machine-readable output, help/documentation, errors and compatibility with existing built-in workflow commands in verification.

User-requested real-project acceptance: after implementation, create a separate workflow source folder under `~/Dev Works`, register and attach it to an existing Ani Pro project, and execute workflows through the implemented CLI. Use `/home/pranavpp/Dev Works/ani-pro-cli` for a diagnostic workflow, preserve its existing uncommitted work, verify product/worktree cwd and frozen external assets, and record actual commands, run IDs, outcomes and registration/data paths.

Real smoke-test agent restriction: do not invoke Claude Code or Codex agents. Prefer shell-only diagnostic workflows; if an agent step is needed, explicitly use OpenCode with OpenCode Go `opencode-go/deepseek-v4.1-flash`, without fallback. Audit child/probe workflows and tier resolution before launching, skip starter execution, and record the actual CLI/model or shell-only execution in the evidence.

User-requested delivery: apply the Impeccable skill to polish the affected decoupling UI, verify the implemented flows in a real browser with agent-browser, and capture representative UI screenshots. After implementation and validation are complete, open a PR targeting `main` with the screenshots, test/smoke evidence, and verified CLI usage instructions in its description.

Remaining proposed defaults: multiple attached sources; built-in source retained; external references always qualified; same-source children initially; explicit script refresh for armed triggers; no automatic dependency installation. None requires changing the core separation of project, source, and workspace.
