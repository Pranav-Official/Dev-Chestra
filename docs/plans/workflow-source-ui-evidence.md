# External workflow sources — UI polish + real browser evidence

Date: 2026-12-17. Surface: Operate (incumbent restrained workbench; `apps/web/PRODUCT.md` and `DESIGN.md` authoritative). Browser: `agent-browser` 0.27.0 with `AGENT_BROWSER_STEALTH=true`, isolated named session `external-workflow-sources-ui` (closed after capture). No credentials/tokens appear in screenshots: the app was opened on plain `http://127.0.0.1:4891/` (`noAuth` loopback smoke server), never the tokenised launch URL.

## Real smoke app and data

Fixture and commands are documented in `docs/plans/workflow-source-ui-fixture.md`. The smoke data directory is `/tmp/opencode/devchestra-source-smoke/data`; source checkouts and product repos live under `/tmp/opencode/devchestra-source-smoke/`. Both products were registered with `--no-starters`; the sources were registered/attached through the real CLI over the live server; the built-in workflow was created through the real CLI/API. All workflows in the fixture are shell-only (`start` → `shell` → `end`) and the run review explicitly reports **"This workflow runs no agents."** No Claude/Codex or other live agent CLI was invoked.

A real shell-only external run was started from the editor Run dialog (`automation:release-check`), completed `succeeded` in 145 ms, and its detail page was used for the provenance screenshot. Run record: id `01MA1GK23F1NP2DF2C3THFYHCB`, status `succeeded`, `sourceBindingId wfsb_01MA1G0SFPY4TTX8WYHV35YMG5`, `workflowSourceId wfs_01MA1G08Y73H0W99VR6KW92BKJ`, `workflowRelativePath workflows/release-check.json`, `sourceAlias automation`, bundle digest `5213cc59…be`, execution revision `82078425…d4`.

## Screenshots (all inspected with view_image)

All files are under `docs/screenshots/external-workflow-sources/`. Theme names match the actual computed `document.documentElement.dataset.theme` value at capture time (verified via browser eval; `light` and `dark` were explicitly set before capture, not inherited from an unverified system preference).

| File | Route / view | Viewport / theme | Actions and evidence |
|---|---|---|---|
| `sources-light-desktop.png` | `/p/p-cf32f5761386d205/settings/sources` | 1440×1000, light | Project settings → Workflow sources. Shows built-in source, editable default `automation` (Team automation), read-only `toolkit` (Release toolkit), health, source checkout paths, source-relative workflows dir, alias/edit-mode/enabled switches, Relink/Detach, and Attach existing source. |
| `sources-light-desktop-lower.png` | same route, inner content scrolled down | 1440×1000, light | Register-folder form (path/name/alias/edit mode/enabled with copy that registration never executes code or imports settings/credentials/MCP) and registered source list. Attached sources have Remove source disabled with recovery tooltip. |
| `sources-dark-desktop.png` | same route, dark | 1440×1000, dark | Dark-theme parity of fields, pills, switches, paths and actions; `dataset.theme = "dark"` verified. |
| `sources-light-narrow.png` | same route, narrow | 390×844, light | Narrow responsive stack of settings nav and source cards; measured `documentElement.scrollWidth = 390`, `.content` scrollWidth = clientWidth = 375 (no horizontal overflow). Long checkout path wraps. |
| `workflows-light-desktop.png` | `/p/p-cf32f5761386d205/workflows` | 1440×1000, light | Library merged across built-in + two external bindings with `Filter by workflow source` (`All sources`, `Project`, `automation`, `toolkit`), per-card source pill, read-only pill, source-relative paths, and source-qualified editor links. |
| `workflows-dark-desktop.png` | same route, dark | 1440×1000, dark | Dark-theme parity of source filter, source/read-only pills, cards and source-qualified links. |
| `workflows-light-narrow.png` | same route, narrow | 390×844, light | Narrow toolbar wraps cleanly; measured toolbar/client/content widths equal (311/311, 375/375; doc 390/390). No horizontal scrollbar. |
| `editor-external-light-desktop.png` | `/p/p-cf32f5761386d205/w/release-check?sourceBindingId=wfsb_01MA1G0SFPY4TTX8WYHV35YMG5` | 1440×1000, light | Editable external source editor after Tidy layout + selecting the shell node. Header shows `Save destination: Editable automation workflows/release-check.json`; canvas source is the staged workflow and inspector shows the shell-only command. |
| `editor-readonly-light-desktop.png` | `/p/p-cf32f5761386d205/w/changelog-check?sourceBindingId=wfsb_01MA1G0T97PF3P9RKHC0QJRVSX` | 1440×1000, light | Read-only shared `toolkit` source: Save destination pill `Read-only`, Save disabled, read-only banner (`Editing and saving are disabled. You can still inspect and run the saved workflow.`), read-only canvas aria-label and no node palette. |
| `run-review-source-light-desktop.png` | Editor Release readiness check → Run → Review and run | 1440×1000, light | Run setup review shows execution workspace (registered project root `/tmp/…/acme-product`, mutable checkout note) alongside `Workflow source`: `automation` · Local checkout · `workflows/release-check.json` · saved revision ETag. Shell commands and agent section show no agents. |
| `run-detail-source-light-desktop.png` | `/p/p-cf32f5761386d205/r/01MA1GK23F1NP2DF2C3THFYHCB` | 1440×1000, light | Real succeeded shell-only run detail. `Workflow source` provenance shows alias/binding, source ID, workflow path, execution revision, bundle digest; replay history loaded (`22 events`, no error banner). |

## UI polish findings and fixes applied

- Settings page heading copy now names workflow sources alongside providers, model tiers, usage and execution.
- `WorkflowSourcesPanel`: refined hierarchy so source identity and shared checkout metadata are distinct from project-local settings. Added source display name, labelled `Source checkout` and `Workflows` metadata, a consistent field row (project-local alias + edit mode + enabled switch via the shared `Switch` component) and a separated right-aligned action row (Set as default / Relink / Detach). Long paths wrap; narrow layout stacks without overflow. Remove source is disabled for sources still attached to projects with an explanatory tooltip; missing/invalid health states retain Relink recovery and warning copy.
- Workflow library narrow toolbar: added `.workflow-source-filter` responsive rules so the new source selector and New group action wrap without causing horizontal overflow at 390 px.
- Removed the accidental invalid 404 capture and the `*-before` artifact; every retained PNG was visually inspected and is a valid rendered app state.
- Fixed a shared integration defect discovered during real run evidence: `run.created` events for external runs carry source provenance fields, but the core/API event payload schema did not declare them, so `/api/runs/:id/events` returned a response-contract 500 and the run detail showed "Replay history unavailable". Updated `RunCreatedPayload` and API schema to include optional source provenance fields, added server assertion for the new event page, rebuilt web/server, and re-captured the run detail screenshot with replay working.

## Browser / console / network checks

- Final checked pages: no console messages and no page errors via `agent-browser console` / `agent-browser errors`.
- Network requests for the run detail returned `200` for run, events (`after=0&upTo=22&limit=500`), and SSE `/stream?after=22`; earlier 500 on `/events?after=0&upTo=11&limit=500` was the event-schema defect above and is fixed.
- Direct SPA route reload works for `/p/:pid/settings/sources` after the static route allowlist fix; no 404 evidence remains.
- Keyboard/accessibility: labels remain associated (`aria-label` on alias/edit-mode/enabled controls/registered source select), switches use `role="switch"` + `aria-checked`, Destructive detach uses a confirmation dialog explaining trigger disarm and frozen-bundle retention, missing states carry recovery copy, and read-only editing uses a disabled fieldset plus read-only canvas label. Focus rings follow the existing global accent outline.

## Validation run for this handoff

- `pnpm --filter @devchestra/web exec vitest run` — **80 files, 725 tests passed** (includes new `workflow-sources-panel.test.tsx` 6 tests and `source-aware-ui.test.tsx` 4 tests).
- `pnpm --filter @devchestra/web typecheck` — passed.
- `pnpm --filter @devchestra/store test` — **17 files, 189 tests passed**, including new v15→v18 trigger migration preservation test (armed webhook/poller definitions/secrets, delivery/dedupe claims, runs/events, foreign_key_check empty).
- `pnpm --filter @devchestra/store typecheck` — passed.
- `pnpm --filter @devchestra/server test` — **39 files, 487 tests passed**. `workflow-source-triggers.test.ts` covers external webhook/poll arm, script+child refresh, failed-refresh retention, old-revision delivery/probe, source-qualified history/events, detach disarm/block, and accepted-run bundle retention. Earlier targeted run of the 4 trigger/source suites: 66 tests passed.
- `pnpm --filter @devchestra/server typecheck` — passed.
- Changed UI/trigger files checked with Biome (`biome check --write` + final targeted `biome check`); pre-existing baseline lint in untouched files is reported separately by parent.
