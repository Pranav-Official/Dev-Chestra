# External workflow sources — shared smoke fixture

Last verified: 2026-12-17 by the UI/triggers agent (real browser evidence in
`workflow-source-ui-evidence.md`). This fixture is safe to reuse from the UI
and CLI agents; it is **shell-only** and uses no live agent provider.

## Safety rule (mandatory)

Never invoke Claude/Claude Code or Codex for real smoke runs. Prefer shell-only
diagnostic workflows. If an agent step is ever required, configure
`cli: "opencode"` with model `opencode-go/deepseek-v4.1-flash` explicitly and
verify the adapter accepts it; never rely on tiers, fallback, or starter
workflows. Register products with `project add --no-starters` and audit child
workflows and probe definitions before launching. The fixture below contains
only `start`, `shell`, and `end` nodes, so no agent CLI is invoked.

## Fixture layout and data directory

- Root: `/tmp/opencode/devchestra-source-smoke`
- Data directory: `/tmp/opencode/devchestra-source-smoke/data`
- Server: `node packages/cli/dist/main.js start --foreground --no-open
  --print-url --data-dir /tmp/opencode/devchestra-source-smoke/data --port 4891`
  (plain `http://127.0.0.1:4891/`; do not capture the tokenised `--print-url`
  value in screenshots or docs)
- Products (both real Git repos, registered with `--no-starters`):
  - `/tmp/opencode/devchestra-source-smoke/acme-product`
  - `/tmp/opencode/devchestra-source-smoke/billing-product`
- Sources (real local checkouts with `devchestra-source.json` manifests):
  - `team-automation`: `workflowsDir: "workflows"`, `bundlePaths:
    ["workflows","scripts","prompts","resources"]`; workflows
    `release-check.json` and `pr-triage.json`; shell scripts
    `scripts/release-check.sh`, `prompts/reviewer.md`,
    `resources/check-rules.json`.
  - `release-toolkit`: `workflowsDir: "workflows"`, `bundlePaths:
    ["workflows","scripts"]`; workflow `changelog-check.json`; shell script
    `scripts/changelog.sh`.
- Built-in project workflow: `project-status` created in `acme-product`
  (shell-only) through `devchestra workflow create --file`.

### Registration/attachment commands

Run from the repo root (CLI built) with the server above running:

```sh
MAIN="packages/cli/dist/main.js"
DATA=/tmp/opencode/devchestra-source-smoke/data
ROOT=/tmp/opencode/devchestra-source-smoke

node "$MAIN" project add "$ROOT/acme-product" --no-starters --data-dir "$DATA" --json
node "$MAIN" project add "$ROOT/billing-product" --no-starters --data-dir "$DATA" --json
node "$MAIN" workflow-source register "$ROOT/team-automation" \
  --name "Team automation" --data-dir "$DATA" --json
node "$MAIN" workflow-source register "$ROOT/release-toolkit" \
  --name "Release toolkit" --data-dir "$DATA" --json
node "$MAIN" project workflow-source attach <team-source-id> \
  --project "$ROOT/acme-product" --alias automation --data-dir "$DATA" --json
node "$MAIN" project workflow-source update automation \
  --project "$ROOT/acme-product" --default --data-dir "$DATA" --json
node "$MAIN" project workflow-source attach <team-source-id> \
  --project "$ROOT/billing-product" --alias automation \
  --edit-mode read-only --data-dir "$DATA" --json
node "$MAIN" project workflow-source attach <toolkit-source-id> \
  --project "$ROOT/acme-product" --alias toolkit \
  --edit-mode read-only --data-dir "$DATA" --json
```

`acme-product` shows the built-in source plus an editable default external
binding (`automation`) and a read-only shared binding (`toolkit`); the same
`team-automation` source is also attached read-only to `billing-product`.
`release-check` runs with the product workspace as cwd and the frozen bundle
at `$DEVCHESTRA_WORKFLOW_DIR`, proving source/workspace separation without
calling any agent CLI.

## Smoke checks

1. `curl -s http://127.0.0.1:4891/api/health` → `ready: true`.
2. `GET /p/<acme-id>/settings/sources` reloads directly (static allowlist
   includes the route) and lists all attached/registered sources with health.
3. Workflow library lists built-in + `automation` + `toolkit` workflows with
   source pills and `Filter by workflow source`.
4. Editor at `/p/<acme-id>/w/release-check?sourceBindingId=<automation-binding>`
   shows `Save destination: Editable automation workflows/release-check.json`
   and `Run` opens a review with `Execution workspace` (product root) plus
   `Workflow source` (automation / Local checkout / saved revision / shell
   commands / "This workflow runs no agents.").
5. Starting the run creates a succeeded shell-only run whose detail page shows
   `Workflow source` provenance (binding, source id, workflow path, execution
   revision, bundle digest) and working event replay history.
6. CLI parity smoke (shell-only) is owned by the CLI agent; it can reuse this
   data directory or a fresh copy of the same fixture:
   `workflow list --source automation`, `run start automation:release-check`,
   `poll probe`, `webhook arm/refresh/status`, `trigger list --json`. All
   trigger status/armed items must include `sourceBindingId`, `armedRevision`,
   `bundleDigest`, and `executionRevision`.
