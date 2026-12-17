# Workflow-source CLI/UI parity checklist

Status: implemented with the remaining gaps listed in §7 on `feat/external-workflow-sources` (2026-12-17); CLI/source/engine/trigger parity tests pass, full-repo Biome has unrelated UI/CSS formatting errors owned by the UI agent.
This is the release-acceptance checklist mapping actual UI actions to CLI
commands and HTTP/API surfaces. Bare workflow IDs always select the built-in
project source; external references use `--source ALIAS` (or stable binding id)
and CLI presentation `ALIAS:WORKFLOW`; workflow JSON `id` stays bare.
`sourceBindingId` is the explicit stable selector on every source-aware route.

## 1. Source management (UI: Settings → Workflow sources)

All source-management CLI commands are direct local-store commands over the
same `WorkflowSourceService` used by the server routes (no running server
required; `--data-dir` selects the database; `--json` emits
`{"type":"summary",...}` machine-readable JSON; non-JSON prints pretty JSON).
Errors are actionable `E_VALIDATION|E_CONFLICT|E_NOT_FOUND|E_FORBIDDEN_PATH`
messages and exit non-zero.

| UI action (`WorkflowSourcesPanel.tsx`) | HTTP/API | CLI command |
|---|---|---|
| Register an existing local folder (`registerLocalSource`) | `POST /api/workflow-sources` | `devchestra workflow-source register <path> [--name n] --data-dir d --json` (alias: `add`) |
| Show registered sources + health/missing/manifest | `GET /api/workflow-sources` | `devchestra workflow-source list --json` |
| Source detail / relink target lookup | `GET /api/workflow-sources/:id` | `devchestra workflow-source show <id\|name> --json` |
| Relink moved checkout (preserves source id/bindings) | `PUT /api/workflow-sources/:id/relink` | `devchestra workflow-source relink <id\|name> <path> --json` |
| Remove a source (fails while attached) | `DELETE /api/workflow-sources/:id` | `devchestra workflow-source remove <id\|name> --json` |
| Attach existing source with alias/editMode/enabled | `POST /api/projects/:pid/workflow-sources` | `devchestra project workflow-source attach <id\|name> --project <dir> --alias <a> [--edit-mode editable\|read-only] [--disabled] --json` |
| Register + attach form in one step | two calls above | `devchestra project workflow-source register-and-attach <path> --project <dir> --alias <a> [--name n] [--edit-mode editable\|read-only] [--disabled] --json` |
| List attached bindings incl. default/disabled/editMode | `GET /api/projects/:pid/workflow-sources` | `devchestra project workflow-source list --project <dir> --json` |
| Inspect one binding | `GET /api/projects/:pid/workflow-sources/:bindingId` | `devchestra project workflow-source show <alias\|bindingId> --project <dir> --json` |
| Rename alias / toggle enabled / change editMode / set default | `PATCH /api/projects/:pid/workflow-sources/:bindingId` | `devchestra project workflow-source update <alias\|bindingId> --project <dir> [--alias a] [--edit-mode editable\|read-only] [--enabled\|--disabled] [--default] --json` |
| Detach binding (disarms triggers, restores built-in default; accepted runs keep frozen refs) | `DELETE /api/projects/:pid/workflow-sources/:bindingId` | `devchestra project workflow-source detach <alias\|bindingId> --project <dir> --json` |
| Shared source attached to multiple products | one source row, one binding per project, alias project-local | same commands per product; verified in `packages/cli/test/external-workflow-sources.test.ts` |
| Source health/manifest display | source views | included in `workflow-source list/show` |

Source rename is done by re-registering the same canonical path with `--name`
(upsert updates the name); there is no standalone PATCH source-name route.

## 2. Source-aware workflow authoring and browsing

Server-backed agent CLI commands (start with `devchestra start --headless`;
all print JSON with `contractVersion: 1`; `ALIAS:ID` is also accepted anywhere
an `ID` positional is accepted; `--source` accepts alias or binding id).

| UI action | HTTP query / route | CLI command |
|---|---|---|
| Workflows page lists every active binding with source labels | `GET /api/projects/:pid/workflows` per binding | `devchestra workflow list --project <dir> [--source <alias>] [--cursor c] [--limit n]` |
| Open/read workflow + ETag (editor/export/duplicate source) | `GET /api/projects/:pid/workflows/:wid?sourceBindingId=` | `devchestra workflow get\|show <ID\|alias:ID> --project <dir> [--source <alias>]` |
| Validate edited/pasted workflow against target project | `POST .../workflows/:wid/validate?sourceBindingId=` | `devchestra workflow validate --project <dir> [--source <alias>] --file <file>` |
| Create blank/template/import workflow in explicit destination | `POST /api/projects/:pid/workflows?sourceBindingId=` | `devchestra workflow create --project <dir> [--source <alias>] --file <file>` |
| Save editor changes with ETag fence | `PUT .../workflows/:wid?sourceBindingId=` + `If-Match` | `devchestra workflow save\|update <ID\|alias:ID> --project <dir> [--source <alias>] --file <file> --if-match <etag>` |
| Duplicate workflow within source | get + create | `devchestra workflow duplicate <ID\|alias:ID> --project <dir> [--source <alias>] [--new-id <id>]` |
| Delete workflow with ETag fence | `DELETE .../workflows/:wid?sourceBindingId=` + `If-Match` | `devchestra workflow delete <ID\|alias:ID> --project <dir> [--source <alias>] --if-match <etag>` |
| Workflow groups read/update (memberships keyed bare or `<bindingId>:<id>`) | `GET/PUT /api/projects/:pid/workflow-groups` | `devchestra workflow groups show --project <dir>` / `workflow groups update --project <dir> --file <file> --if-match <etag>` (keys use binding id; list bindings for id) |
| Read-only/disabled/missing source guardrails | `E_FORBIDDEN` / `E_CONFLICT` from service | same error codes; CLI rejects before mutating |
| Source-root `promptFile` (manifest sources) | source-root-relative `.md` validation + staged inline | same validation on `workflow validate/create/save` and run/trigger freeze |

## 3. Runs, history, archive and workspace selection

| UI action | HTTP/API | CLI command |
|---|---|---|
| RunDialog source selection + workspace selection + idempotency key | `POST .../workflows/:wid/runs?sourceBindingId=` freezes staged bundle/provenance before launch | `devchestra run start <ID\|alias:ID> --project <dir> [--source <alias>] [--workspace project\|new-worktree\|existing-worktree] [--worktree-path <dir>] [--idempotency-key k] [--param k=v] [--params-file f]` |
| Embedded no-server start path | `engine.launch` with prepared provenance + `WorkflowAssetPort` | `devchestra run <alias:WORKFLOW> --project <dir> [--workspace ...] [--data-dir ...]` |
| Run details show source binding/source/alias/path/bundle/revision | `GET /api/runs/:rid`, list summaries | `devchestra run show <run-id>` / `run status <run-id>` include provenance fields |
| History page filters by source + workflow + status + archived | `GET /api/runs?sourceBindingId=&workflow=&status=&archived=` | `devchestra run list --project <dir> [--source <alias>] [--workflow <id>] [--status s] [--archived true\|false]` |
| Sidebar per-workflow summaries/history partition | `GET /api/projects/:pid/run-summaries?sourceBindingId=` | `devchestra project run-summaries --project <dir> [--source <alias>]` |
| Archive all completed runs of one source workflow | `POST .../workflows/:wid/archive-runs?sourceBindingId=` | `devchestra workflow archive-runs <ID\|alias:ID> --project <dir> [--source <alias>]` |
| Archive/restore one run | `POST /api/runs/:id/archive\|restore` | `devchestra run archive <run-id>` / `run restore <run-id>` |
| Pause/edit-source/resume frozen assets | engine materializes retained bundle; verifies before each dispatch; fails explicitly if missing/corrupt | `run wait` / `approval resolve` / `run output` (no source re-read); real smoke evidence in `workflow-source-smoke-test.md` |

## 4. Triggers (UI: editor Trigger controls + Home armed list)

Server-backed agent CLI; every trigger command accepts `--source <alias>` or
`ALIAS:WORKFLOW` to address an external workflow; bare IDs remain built-in.

| UI action | HTTP/API | CLI command |
|---|---|---|
| Webhook status | `GET .../workflows/:wid/webhook?sourceBindingId=` | `devchestra webhook status <ID\|alias:ID> --project <dir> [--source <alias>]` |
| Arm webhook | `POST .../webhook/arm?sourceBindingId=` | `devchestra webhook arm <ID\|alias:ID> --project <dir> [--source <alias>]` |
| Disarm webhook | `POST .../webhook/disarm?sourceBindingId=` | `devchestra webhook disarm <ID\|alias:ID> --project <dir> [--source <alias>]` |
| Rotate webhook secret | `POST .../webhook/rotate?sourceBindingId=` | `devchestra webhook rotate <ID\|alias:ID> --project <dir> [--source <alias>]` |
| Refresh armed webhook revision | `POST .../webhook/refresh?sourceBindingId=` | `devchestra webhook refresh <ID\|alias:ID> --project <dir> [--source <alias>]` |
| Poll status | `GET .../workflows/:wid/polling?sourceBindingId=` | `devchestra poll status <ID\|alias:ID> --project <dir> [--source <alias>]` |
| Arm poller with interval | `POST .../polling/arm?sourceBindingId=` `{intervalSeconds}` | `devchestra poll arm <ID\|alias:ID> --project <dir> [--source <alias>] --interval <seconds>` |
| Disarm poller | `POST .../polling/disarm?sourceBindingId=` | `devchestra poll disarm <ID\|alias:ID> --project <dir> [--source <alias>]` |
| Refresh armed poller revision | `POST .../polling/refresh?sourceBindingId=` | `devchestra poll refresh <ID\|alias:ID> --project <dir> [--source <alias>]` |
| Probe now (no run) | `POST .../polling/probe-now?sourceBindingId=` | `devchestra poll probe <ID\|alias:ID> --project <dir> [--source <alias>]` |
| Home armed triggers list | `GET /api/triggers/armed` | `devchestra trigger list` |
| Armed trigger disarm from Home | poll/webhook disarm by source binding | use `poll disarm` / `webhook disarm` with `--source` |

Script/prompt-only edits change the next refreshed trigger revision, never an
already-armed revision; failed refresh keeps the previous armed bundle and
reports `refreshError`. Detach disarms triggers and releases their bundle
retentions transactionally before the binding detaches.

## 5. Documentation and machine-readable contract

- Main help: `devchestra --help`; agent help/capabilities: `devchestra project --help`,
  `devchestra workflow --help`, `devchestra webhook --help`, `devchestra poll --help`,
  `devchestra trigger --help`, `devchestra capabilities --json` (includes every
  command and flag, including `--source`/`--interval`).
- Source help: `devchestra workflow-source --help`.
- Skills: `devchestra skill ops` (external source CLI lifecycle + triggers) and
  `devchestra skill triggers` (trigger CLI/API/UI management).
- READMEs: root `README.md` overview; `packages/cli/README.md` copy-pastable
  manifest/register/attach/list/start/workspace/inspect/refresh guide.
- Offline source commands with `--json` emit single-line JSON summaries;
  server agent commands emit JSON with `contractVersion: 1`; streaming watch is
  JSONL; errors are structured on stderr with code/message/details/hint.

## 6. Verification evidence (actual tests)

- `packages/cli/test/external-workflow-sources.test.ts` — real filesystem/Git:
  offline register/list/show/relink/remove/attach/register-and-attach/update/
  detach JSON summaries; qualified `devchestra run` project + new-worktree cwd;
  env vars; script-only revision changes with stable workflow hash; same-source
  children/provenance; duplicate workflow ids across two sources remain
  separate; one source attached to two products with distinct bindings and
  workspaces; legacy built-in run compatibility.
- `packages/cli/test/external-workflow-cli.e2e.test.ts` — actual built CLI +
  live headless server JSON contract for source-aware workflow list/get/show/
  validate/create/save/delete, qualified run start/watch/history/archive-runs,
  polling probe/status/arm/refresh/disarm, webhook arm/status/rotate/refresh/
  disarm, and `trigger list`, all with a shell-only source.
- `packages/engine/test/external-workflow-sources.test.ts` — frozen
  pause/resume after source edit+deletion, child inheritance/provenance,
  explicit missing-bundle failure, idempotency over binding+revision,
  cross-source rejection, new product worktree cwd, runtime env for shell/
  agent request/gateway shell scope, `.git`-excluding root capture.
- `packages/server/test/workflow-bundles.test.ts` — manifest/staging/prompt
  paths, script-only revision, Git dirty snapshot, symlink/hardlink/credential/
  submodule/traversal/size bounds, corrupt bundle/mode detection.
- Real smoke: `docs/plans/workflow-source-smoke-test.md` (Ani Pro CLI shell-only
  runs, project + new-worktree, pause/edit-source/resume frozen v1 proof).

## 7. Remaining coordination notes

1. **Offline source CLI vs live server cache**: `workflow-source` and
   `project workflow-source` commands operate directly on the selected SQLite
   data directory (same store tables the server reads). They do not go through
   HTTP; UI queries refetch from SQLite, but a running server does not receive
   cross-process event-bus hints. Run a source-aware query/refresh or restart
   only if immediate live-stream invalidation is needed. This is intentional
   per the offline-management CLI contract.
2. **Detached-binding listing**: API/registry expose active bindings and
   immutable per-run provenance; detached rows remain in SQLite for history,
   but no listing UI/CLI exists (not needed by UI). `project workflow-source
   show` resolves active bindings only.
3. **Group keys use binding ids**: UI and API group memberships are keyed
   `workflowGroupKey` (`<bindingId>:<workflowId>` external; bare built-in).
   CLI groups commands operate on the whole project groups document and do not
   take `--source`; obtain binding ids from `project workflow-source list`.
4. **Codex resume read-dir**: Claude passes `permissions.extraReadDirs` as
   `--add-dir`; Codex fresh accepts `--add-dir` via cliOptions but Codex resume
   rejects `--add-dir`, and OpenCode/Pi have no path sandbox flag. Runtime env
   `DEVCHESTRA_WORKFLOW_DIR` and agent prompt context are always provided;
   provider-specific resume directory flags remain a provider-adapter follow-up.
5. **Project/source rename**: project relink exists; source rename is
   re-registering the same canonical path with `--name`; no standalone
   PATCH-source-name endpoint.
6. **Trigger hook signature**: `WebhookService`/`PollService`
   `afterSave`/`afterDelete` take the same `{sourceBindingId?}` options object
   that workflow routes pass; trigger routes/services accept the raw query
   selector and normalize to stored binding identity. Detach disarm and
   retention cleanup are wired in `createBrowserApp`.
