import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { FakeClock } from "@devchestra/core";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { openStore, type Store } from "../src/index.js";
import { MIGRATIONS } from "../src/migrate.js";

const cleanups: (() => void)[] = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function setup(): { store: Store; clock: FakeClock } {
  const dir = mkdtempSync(join(tmpdir(), "devchestra-trigger-source-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const clock = new FakeClock(1_700_000_000_000);
  const store = openStore({ file: join(dir, "devchestra.db"), clock });
  cleanups.push(() => {
    try {
      store.close();
    } catch {
      // already closed
    }
  });
  store.projects.ensure({ id: "p", name: "Project", path: join(dir, "repo"), kind: "git" });
  return { store, clock };
}

const SNAPSHOT = {
  schemaVersion: 1,
  id: "review",
  name: "review",
  graph: { nodes: [], edges: [] },
};

function webhookArm(revision: string) {
  return {
    armedRevision: revision,
    snapshot: SNAPSHOT,
    snapshotRaw: JSON.stringify(SNAPSHOT),
    bundle: {},
    bundleDigest: revision === "ext" ? "digest-ext" : null,
    executionRevision: revision === "ext" ? "exec-ext" : null,
    provenance:
      revision === "ext"
        ? { sourceBindingId: "wfsb_ext", bundleDigest: "digest-ext", executionRevision: "exec-ext" }
        : null,
  };
}

describe("trigger source identity (migration 0018)", () => {
  it("keeps the same workflow id in built-in and external sources isolated", () => {
    const { store } = setup();
    store.webhooks.create({
      hookId: "hook_builtin",
      projectId: "p",
      workflowId: "review",
      signingSecret: "s1",
    });
    store.webhooks.create({
      hookId: "hook_ext",
      projectId: "p",
      workflowId: "review",
      sourceBindingId: "wfsb_ext",
      signingSecret: "s2",
    });
    expect(store.webhooks.trigger("p", "review")?.hookId).toBe("hook_builtin");
    expect(store.webhooks.trigger("p", "review", null)?.hookId).toBe("hook_builtin");
    expect(store.webhooks.trigger("p", "review", "builtin")?.hookId).toBe("hook_builtin");
    expect(store.webhooks.trigger("p", "review", "wfsb_ext")?.hookId).toBe("hook_ext");
    expect(store.webhooks.trigger("p", "review", "wfsb_ext")?.sourceBindingId).toBe("wfsb_ext");
    expect(store.webhooks.trigger("p", "review")?.sourceBindingId).toBeNull();
  });

  it("round-trips the armed bundle digest, execution revision and provenance", () => {
    const { store } = setup();
    store.webhooks.create({
      hookId: "hook_ext",
      projectId: "p",
      workflowId: "review",
      sourceBindingId: "wfsb_ext",
      signingSecret: "s2",
    });
    store.webhooks.arm("hook_ext", webhookArm("ext"));
    const runtime = store.webhooks.runtimeFor("hook_ext");
    expect(runtime?.bundleDigest).toBe("digest-ext");
    expect(runtime?.executionRevision).toBe("exec-ext");
    expect(runtime?.provenance).toMatchObject({ sourceBindingId: "wfsb_ext" });
    expect(store.webhooks.listArmedBundleRefs()).toEqual([
      { bundleDigest: "digest-ext", executionRevision: "exec-ext" },
    ]);
    expect(store.webhooks.authFor("hook_ext")?.sourceBindingId).toBe("wfsb_ext");
  });

  it("disarms only the triggers of one binding, leaving the others armed", () => {
    const { store } = setup();
    store.webhooks.create({
      hookId: "hook_builtin",
      projectId: "p",
      workflowId: "review",
      signingSecret: "s1",
    });
    store.webhooks.create({
      hookId: "hook_ext",
      projectId: "p",
      workflowId: "review",
      sourceBindingId: "wfsb_ext",
      signingSecret: "s2",
    });
    store.webhooks.arm("hook_builtin", webhookArm("builtin"));
    store.webhooks.arm("hook_ext", webhookArm("ext"));
    store.webhooks.disarmForBinding("p", "wfsb_ext");
    expect(store.webhooks.trigger("p", "review")?.armed).toBe(true);
    expect(store.webhooks.trigger("p", "review", "wfsb_ext")?.armed).toBe(false);
    expect(store.webhooks.listArmed().map((row) => row.hookId)).toEqual(["hook_builtin"]);
  });

  it("isolates pollers by binding and disarms per binding", () => {
    const { store } = setup();
    store.pollTriggers.create({ pollerId: "pol_builtin", projectId: "p", workflowId: "review" });
    store.pollTriggers.create({
      pollerId: "pol_ext",
      projectId: "p",
      workflowId: "review",
      sourceBindingId: "wfsb_ext",
    });
    store.pollTriggers.arm("pol_builtin", {
      armedRevision: "r1",
      snapshot: SNAPSHOT,
      snapshotRaw: JSON.stringify(SNAPSHOT),
      bundle: {},
      intervalSeconds: 60,
    });
    store.pollTriggers.arm("pol_ext", {
      armedRevision: "r2",
      snapshot: SNAPSHOT,
      snapshotRaw: JSON.stringify(SNAPSHOT),
      bundle: {},
      intervalSeconds: 60,
      bundleDigest: "digest-ext",
      executionRevision: "exec-ext",
      provenance: { sourceBindingId: "wfsb_ext" },
    });
    expect(store.pollTriggers.trigger("p", "review")?.pollerId).toBe("pol_builtin");
    expect(store.pollTriggers.trigger("p", "review", "wfsb_ext")?.sourceBindingId).toBe("wfsb_ext");
    expect(store.pollTriggers.runtimeFor("pol_ext")?.bundleDigest).toBe("digest-ext");
    expect(store.pollTriggers.listArmedBundleRefs()).toEqual([
      { bundleDigest: "digest-ext", executionRevision: "exec-ext" },
    ]);
    store.pollTriggers.disarmForBinding("p", "wfsb_ext");
    expect(store.pollTriggers.trigger("p", "review")?.armed).toBe(true);
    expect(store.pollTriggers.trigger("p", "review", "wfsb_ext")?.armed).toBe(false);
  });

  it("rejects a second trigger with the same compound identity", () => {
    const { store } = setup();
    store.webhooks.create({
      hookId: "hook_1",
      projectId: "p",
      workflowId: "review",
      signingSecret: "s1",
    });
    expect(() =>
      store.webhooks.create({
        hookId: "hook_2",
        projectId: "p",
        workflowId: "review",
        signingSecret: "s2",
      }),
    ).toThrow();
  });
});

describe("migration 0018 upgrade from v15", () => {
  it("preserves armed triggers, secrets, delivery/dedupe claims, runs and events with clean foreign keys", () => {
    const dir = mkdtempSync(join(tmpdir(), "devchestra-trigger-upgrade-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "devchestra.db");
    const migrationsDir = fileURLToPath(new URL("../migrations/", import.meta.url));
    const now = 1_700_000_000_000;
    const seed = new Database(file);
    try {
      seed.pragma("foreign_keys = ON");
      for (const migration of MIGRATIONS.filter((entry) => entry.version < 16)) {
        seed.exec(readFileSync(`${migrationsDir}${migration.file}`, "utf8"));
        seed
          .prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)")
          .run(migration.version, 1);
      }
      seed.exec("PRAGMA user_version = 15");

      const snapshot = JSON.stringify({
        schemaVersion: 1,
        id: "review",
        name: "Review",
        graph: { nodes: [], edges: [] },
      });
      const bundle = JSON.stringify({ child: { id: "child" } });
      seed
        .prepare(
          "INSERT INTO projects (id, name, path, kind, added_at, next_run_number) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run("p", "Project", join(dir, "repo"), "git", 1, 2);
      seed
        .prepare(
          `INSERT INTO runs (id, project_id, workflow_id, run_number, kind, status,
            workflow_hash, snapshot_json, snapshot_raw, params_json, budgets_json, created_at,
            workspace_json, archived_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          "01ARZ3NDEKTSV4RRFFQ69G5FAV",
          "p",
          "review",
          1,
          "run",
          "succeeded",
          "hash",
          snapshot,
          snapshot,
          "{}",
          "{}",
          10,
          null,
          null,
        );
      seed
        .prepare(
          "INSERT INTO events (run_id, ts, path, type, actor, v, payload) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run("01ARZ3NDEKTSV4RRFFQ69G5FAV", 11, "", "run.created", "system", 1, "{}");
      seed
        .prepare(
          `INSERT INTO workflow_triggers
            (id, project_id, workflow_id, armed, signing_secret, armed_revision,
             armed_snapshot_json, armed_snapshot_raw, armed_bundle_json, armed_at,
             refresh_error, last_delivery_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          "hook-legacy",
          "p",
          "review",
          1,
          "a".repeat(40),
          "legacy-revision",
          snapshot,
          snapshot,
          bundle,
          20,
          null,
          null,
          20,
          20,
        );
      seed
        .prepare(
          `INSERT INTO workflow_pollers
            (id, project_id, workflow_id, armed, interval_seconds, armed_revision,
             armed_snapshot_json, armed_snapshot_raw, armed_bundle_json, armed_at,
             next_due_at, last_tick_at, last_outcome, last_run_id, consecutive_failures,
             last_error, refresh_error, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          "pol-legacy",
          "p",
          "review",
          1,
          60,
          "legacy-poll-revision",
          snapshot,
          snapshot,
          bundle,
          20,
          80,
          null,
          null,
          null,
          0,
          null,
          null,
          20,
          20,
        );
      seed
        .prepare(
          `INSERT INTO webhook_deliveries (hook_id, delivery_id, fingerprint, run_id, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(
          "hook-legacy",
          "gh-legacy-1",
          "legacy-fingerprint",
          "01ARZ3NDEKTSV4RRFFQ69G5FAV",
          now - 1000,
        );
      seed
        .prepare(
          `INSERT INTO poll_dedupe_claims (poller_id, dedupe_key, run_id, created_at)
           VALUES (?, ?, ?, ?)`,
        )
        .run("pol-legacy", "legacy-dedupe", "01ARZ3NDEKTSV4RRFFQ69G5FAV", now - 1000);
    } finally {
      seed.close();
    }

    const clock = new FakeClock(now);
    const store = openStore({ file, clock });
    cleanups.push(() => {
      try {
        store.close();
      } catch {
        // already closed
      }
    });
    expect(store.runs.get("01ARZ3NDEKTSV4RRFFQ69G5FAV" as never)?.status).toBe("succeeded");
    expect(store.events.list("01ARZ3NDEKTSV4RRFFQ69G5FAV" as never)).toHaveLength(1);
    const webhook = store.webhooks.runtimeFor("hook-legacy");
    expect(webhook).toMatchObject({
      hookId: "hook-legacy",
      projectId: "p",
      workflowId: "review",
      sourceBindingId: null,
      armed: true,
      signingSecret: "a".repeat(40),
      armedRevision: "legacy-revision",
      bundleDigest: null,
      executionRevision: null,
      provenance: null,
    });
    expect(webhook?.snapshot).toMatchObject({ id: "review" });
    expect(webhook?.bundle).toEqual({ child: { id: "child" } });
    expect(store.webhooks.authFor("hook-legacy")?.signingSecret).toBe("a".repeat(40));
    expect(
      store.webhooks.peekDelivery({
        hookId: "hook-legacy",
        deliveryId: "gh-legacy-1",
        fingerprint: "legacy-fingerprint",
      }),
    ).toEqual({ kind: "duplicate", runId: "01ARZ3NDEKTSV4RRFFQ69G5FAV" });
    const poller = store.pollTriggers.runtimeFor("pol-legacy");
    expect(poller).toMatchObject({
      pollerId: "pol-legacy",
      projectId: "p",
      workflowId: "review",
      sourceBindingId: null,
      armed: true,
      intervalSeconds: 60,
      armedRevision: "legacy-poll-revision",
      bundleDigest: null,
      executionRevision: null,
      provenance: null,
      nextDueAt: 80,
    });
    expect(poller?.snapshot).toMatchObject({ id: "review" });
    expect(poller?.bundle).toEqual({ child: { id: "child" } });
    expect(store.pollTriggers.dedupeRunFor("pol-legacy", "legacy-dedupe")).toBe(
      "01ARZ3NDEKTSV4RRFFQ69G5FAV",
    );
    // The rebuilt compound identity now allows a second source with the same bare id.
    store.webhooks.create({
      hookId: "hook-external",
      projectId: "p",
      workflowId: "review",
      sourceBindingId: "wfsb_new",
      signingSecret: "b".repeat(40),
    });
    store.pollTriggers.create({
      pollerId: "pol-external",
      projectId: "p",
      workflowId: "review",
      sourceBindingId: "wfsb_new",
    });
    expect(store.webhooks.trigger("p", "review")?.hookId).toBe("hook-legacy");
    expect(store.webhooks.trigger("p", "review", "wfsb_new")?.hookId).toBe("hook-external");
    expect(store.pollTriggers.trigger("p", "review")?.pollerId).toBe("pol-legacy");
    expect(store.pollTriggers.trigger("p", "review", "wfsb_new")?.pollerId).toBe("pol-external");
    store.close();

    const raw = new Database(file, { readonly: true });
    try {
      expect(raw.pragma("user_version", { simple: true })).toBe(18);
      expect(raw.pragma("foreign_key_check")).toEqual([]);
      const deliveries = raw
        .prepare("SELECT hook_id, delivery_id, fingerprint, run_id FROM webhook_deliveries")
        .all();
      expect(deliveries).toContainEqual({
        hook_id: "hook-legacy",
        delivery_id: "gh-legacy-1",
        fingerprint: "legacy-fingerprint",
        run_id: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
      });
      const claims = raw
        .prepare("SELECT poller_id, dedupe_key, run_id FROM poll_dedupe_claims")
        .all();
      expect(claims).toContainEqual({
        poller_id: "pol-legacy",
        dedupe_key: "legacy-dedupe",
        run_id: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
      });
      expect(
        raw
          .prepare("SELECT COUNT(*) AS count FROM events WHERE run_id = ?")
          .get("01ARZ3NDEKTSV4RRFFQ69G5FAV"),
      ).toEqual({ count: 1 });
    } finally {
      raw.close();
    }
  });
});
