# External workflow sources — validation

Validated on 2026-12-17 on `feat/external-workflow-sources`.

## Automated checks

Workspace tests use `node scripts/workspaces.mjs exec <package> -- vitest run` (or the equivalent package test script). The combined test run and follow-up package runs produced these final results:

| Package | Passed | Skipped |
| --- | ---: | ---: |
| core | 113 | 0 |
| schema | 309 | 0 |
| adapters | 299 | 1 |
| api | 209 | 0 |
| decisions | 95 | 0 |
| store | 189 | 0 |
| workspaces | 66 | 0 |
| engine | 270 | 0 |
| mcp | 13 | 0 |
| server | 487 | 0 |
| cli | 148 | 11 |
| web | 725 | 0 |
| e2e-workflows (HTTP/fixture suite) | 50 | 0 |
| e2e-run-viewer (HTTP/fixture suite) | 4 | 0 |

The skips are existing adapter/platform-gated CLI tests. Fixture suites use fake processes/SDK stand-ins, not live coding agents. Real project smoke workflows use shell nodes only.

- Workspace build and typecheck pass.
- Dependency Cruiser passes with no dependency violations.
- `node scripts/check-browser.mjs` passes for core/schema/api/web browser-safe entry points.
- `git diff --check` passes.
- Biome over all changed TypeScript/CSS/JSON/SQL files exits successfully (non-failing test-style warnings remain).

Repository-wide Biome still reports **23 errors in unchanged files**: existing formatting/import order issues, two existing SVG title issues, and a pre-existing test accessibility diagnostic. Consequently the aggregate `npm run check` stops at its Biome stage. These are baseline issues, not waived new-feature errors. Build, typecheck, dependency and browser-safe checks were also run separately. No unrelated formatting sweep or lint-rule suppression was added.

## Integration fixes found during verification

- Broke a source-registry/authoring type dependency cycle by extracting their shared target-project interface.
- Added the source settings routes to the server's SPA allowlist and covered direct reloads in the static-serving tests.
- Made CLI detach disarm source-specific polling/webhook triggers and release armed bundle retentions atomically, matching the UI lifecycle.
- Added source provenance to the strict run-created API event schema so external runs load event replay correctly.
- Preserved loop-outcome regression assertions and restored the corresponding outcome labels on run-canvas nodes.
- Updated CLI skill-contract assertions for the newly supported trigger commands.
- Made old fixture harnesses explicitly request secure mode, and workflow fixtures explicitly skip starters. This preserves authentication assertions and prevents automatic starter/provider discovery from contaminating empty-project/no-spawn tests.

The populated v15→v18 migration test verifies that trigger definitions/signing secrets, delivery/dedupe claims, runs and events survive table rebuilding, and that `PRAGMA foreign_key_check` is empty.

## Real project and browser evidence

- [Ani Pro smoke commands and results](workflow-source-smoke-test.md): external source at `/home/pranavpp/Dev Works/devchestra-test-workflows`, target `/home/pranavpp/Dev Works/ani-pro-cli`, isolated data at `/home/pranavpp/Dev Works/devchestra-smoke-data`. Project-workspace, fresh-worktree and pause/edit-source/continue runs succeeded. Paused execution used the original v1 assets after live-source edits. Existing target-project changes were preserved. No Claude or Codex agents were invoked; all smoke workflows were shell-only.
- [UI polish and browser evidence](workflow-source-ui-evidence.md): Impeccable polish, agent-browser interaction against the real app, light/dark desktop and 390px layouts, read-only authoring, run review/provenance and successful replay. Screenshots use a separate real CLI-registered two-product fixture to show source sharing and multiple edit modes. Browser session and UI smoke server were closed afterward.
- [CLI/UI parity checklist](workflow-source-cli-parity.md): source lifecycle, authoring, run/history/groups and triggers, with actual command/API mappings.

## Scope boundaries

This release supports existing local workflow checkouts, same-source child calls, declared asset bundles, and conservative bundle retention. Managed remote Git acquisition and cross-source child calls remain deferred. This does not freeze the product checkout, OS tools or network responses, and is not an OS sandbox. Missing/corrupt frozen bundles fail explicitly rather than loading current live-source files.
