# External workflow sources — Ani Pro smoke test

Verified 2026-12-17 with the current-checkout CLI (`node packages/cli/dist/main.js`). All workflows were shell-only, with an approval gate for pause/continue. No agent CLI, tier, network call or dependency installation was used. Registration used `--no-starters`.

## Retained setup

- Target: `/home/pranavpp/Dev Works/ani-pro-cli`, project `p-3e32d6b5e32c7b07`.
- New separate workflow folder: `/home/pranavpp/Dev Works/devchestra-test-workflows`, source `wfs_01MA1FZT641FB5Z12X4RG77830`.
- Binding: `wfsb_01MA1FZTN2ZKDVAF3PH1VJ9MHN`, alias `ani`, editable and enabled.
- Isolated data: `/home/pranavpp/Dev Works/devchestra-smoke-data`.
- Server used `http://127.0.0.1:4895/` and was stopped after verification. Registered sources, runs and assets remain in the data directory.
- Original transcript: `/tmp/opencode/devchestra-source-smoke-commands.txt`; server log: `/tmp/opencode/devchestra-source-smoke-server.log`.

The source manifest is:

```json
{"version":1,"workflowsDir":"workflows","bundlePaths":["workflows","scripts","resources"]}
```

The folder contains `workflows/diagnostic.json`, `workflows/frozen-pause.json`, `scripts/diagnostic.sh`, `scripts/diag-marker.txt`, and `resources/identity.json`. The diagnostic script asserts cwd equals `DEVCHESTRA_WORKSPACE_DIR`, verifies the workflow bundle is outside the product workspace, reads the target's package identity and frozen asset markers, and saves `diagnostic.json` under `DEVCHESTRA_RUN_DATA_DIR`.

## Commands and outcomes

Quoted reconstruction of the commands in the transcript (run from the DevChestra checkout root; change idempotency keys for new runs):

```sh
cli() { node "/home/pranavpp/Dev Works/DevChestra/packages/cli/dist/main.js" "$@"; }
DATA="/home/pranavpp/Dev Works/devchestra-smoke-data"
PROJECT="/home/pranavpp/Dev Works/ani-pro-cli"
SOURCE="/home/pranavpp/Dev Works/devchestra-test-workflows"

cli start --headless --foreground --no-open --port 4895 --data-dir "$DATA"
# Run subsequent commands in a second terminal while the server runs.
cli project add "$PROJECT" --no-starters --data-dir "$DATA"
cli workflow-source register "$SOURCE" --name ani-team --data-dir "$DATA" --json
cli project workflow-source attach ani-team --project "$PROJECT" --alias ani --data-dir "$DATA" --json
cli workflow list --project "$PROJECT" --source ani --data-dir "$DATA"
cli run start ani:diagnostic --project "$PROJECT" --data-dir "$DATA" --idempotency-key smoke-project-1
cli run start ani:diagnostic --project "$PROJECT" --workspace new-worktree --data-dir "$DATA" --idempotency-key smoke-worktree-1
cli run start ani:frozen-pause --project "$PROJECT" --data-dir "$DATA" --idempotency-key smoke-pause-1
```

For the retained setup, list/show its existing attachment rather than trying to attach it again. Registration is idempotent.

| Scenario | Run ID | Recorded result |
| --- | --- | --- |
| Product checkout | `01MA1FZVPGNAZW503ZWT5CMSGF` | Succeeded; cwd/workspace = Ani Pro checkout; package `ani-pro-cli@0.1.0`; resource marker `v1`, script marker `script-marker-v1`. |
| Fresh worktree | `01MA1G07QV50JK922CBV3GZPT8` | Succeeded; cwd/workspace = isolated data `projects/p-3e32d6b5e32c7b07/runs/<runId>/worktree`; same package and v1 markers. |
| Pause, edit source, continue | `01MA1G0ZKN5Y89AG6PJAXBSC76` | Waited for approval; live markers changed to v2; after approval, succeeded still using the frozen v1 markers. |

All three run records were independently re-read from the retained SQLite store during final integration and have status `succeeded`. Bundle digest: `d8d9bf76f7702e48847fa9eb13943d69cdb13513e5d8d40d7194b93b88121e48`. Diagnostic execution revision: `68f78d4e829705e6156ed1ad010af1b0c44b5d5dacae7bda91987636172ad98e`. Pause workflow execution revision: `9894a8a84da2a8826e5b61537b5eafabd33408cd6dd00f88699af347af0e8a66` (different root, same source snapshot).

The pause was approved using request `01MA1G0ZKN5Y89AG6PJAXBSC76:gate:1:2`, attempt 1/generation 2, with `approval resolve --path gate --decision approve` and its request/attempt/generation fences. Obtain fresh fences from `approval list` for any new run.

Restart the isolated server, then inspect the actual outputs:

```sh
cli run show 01MA1FZVPGNAZW503ZWT5CMSGF --data-dir "$DATA"
cli run output 01MA1FZVPGNAZW503ZWT5CMSGF 01MA1FZVTJ3K14G7YRK357MDH5 --data-dir "$DATA"
cli run output 01MA1G07QV50JK922CBV3GZPT8 01MA1G0845C46M4N11NJM1ZY1H --data-dir "$DATA"
cli run output 01MA1G0ZKN5Y89AG6PJAXBSC76 01MA1G10K83VKMWEQ8FAMJ44M5 --data-dir "$DATA"
```

Canonical bundles are under `workflow-bundles/<digest>`, run copies under `workflow-assets/runs/<runId>`, and diagnostic JSON under `runs/<runId>/data`.

## Preservation

Source markers were restored to v1. Final target Git status matches the initial status: four modified files (`src/core/orchestrator.ts`, `src/sources/metadata/anilist.ts`, `src/storage/library-scanner.ts`, `src/tui/screens/EpisodesScreen.tsx`) and untracked `tests/`. The smoke did not modify product code, discard changes, install dependencies or run starters.

The [browser fixture](workflow-source-ui-fixture.md) separately demonstrates two products sharing sources and editable/read-only bindings. See [UI evidence](workflow-source-ui-evidence.md) for its screenshots and interaction results.
