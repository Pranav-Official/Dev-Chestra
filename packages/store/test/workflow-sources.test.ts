import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DevChestraError, FakeClock, FakeIdGen, type Path, type RunId } from "@devchestra/core";
import { afterEach, describe, expect, it } from "vitest";
import { openStore, type Store } from "../src/index.js";

const cleanups: (() => void)[] = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function harness(): { store: Store; dir: string; clock: FakeClock } {
  const dir = mkdtempSync(join(tmpdir(), "devchestra-sources-store-"));
  const clock = new FakeClock(1_700_000_000_000);
  const store = openStore({
    file: join(dir, "devchestra.db"),
    clock,
    idGen: new FakeIdGen("src"),
  });
  cleanups.push(() => {
    try {
      store.close();
    } catch {
      // already closed
    }
    rmSync(dir, { recursive: true, force: true });
  });
  store.projects.ensure({ id: "p1", name: "One", path: join(dir, "one"), kind: "folder" });
  store.projects.ensure({ id: "p2", name: "Two", path: join(dir, "two"), kind: "git" });
  return { store, dir, clock };
}

function failure(fn: () => unknown): DevChestraError {
  try {
    fn();
  } catch (error) {
    if (error instanceof DevChestraError) return error;
    throw error;
  }
  throw new Error("expected a DevChestraError");
}

function createRun(
  store: Store,
  input: {
    projectId?: string;
    workflowId?: string;
    bindingId?: string;
    sourceId?: string | null;
    kind?: "run" | "poll_probe";
    alias?: string | null;
  } = {},
): RunId {
  return store.runs.create({
    projectId: input.projectId ?? "p1",
    workflowId: input.workflowId ?? "review",
    workflowHash: "hash",
    snapshot: { schemaVersion: 1, id: input.workflowId ?? "review", name: "Review" },
    snapshotRaw: "{}",
    ...(input.kind === undefined ? {} : { kind: input.kind }),
    ...(input.bindingId === undefined
      ? {}
      : {
          source: {
            sourceBindingId: input.bindingId,
            workflowSourceId: input.sourceId ?? "wfs_test",
            workflowRelativePath: `workflows/${input.workflowId ?? "review"}.json`,
            sourceAlias: input.alias ?? "team",
            bundleDigest: "digest-a",
            snapshotId: "exec-a",
          },
        }),
  }).runId;
}

function finish(store: Store, runId: RunId): void {
  store.events.append(runId, [
    { runId, path: "" as Path, type: "run.cancelled", actor: "user", payload: {} },
  ]);
}

describe("workflow source registry store", () => {
  it("backfills one built-in binding per project and keeps it stable", () => {
    const { store } = harness();
    const first = store.workflowSources.ensureBuiltInBinding("p1");
    expect(first).toMatchObject({
      projectId: "p1",
      sourceId: null,
      kind: "builtin",
      alias: null,
      enabled: true,
      editMode: "editable",
      isDefault: true,
      layoutRevision: 1,
      detachedAt: null,
    });
    expect(first.id.startsWith("wfsb_")).toBe(true);
    expect(store.workflowSources.ensureBuiltInBinding("p1").id).toBe(first.id);
    const list = store.workflowSources.listBindingsForProject("p1");
    expect(list.map((row) => row.id)).toEqual([first.id]);
    expect(list[0]?.kind).toBe("builtin");
  });

  it("registers, revives, relinks and removes local sources by canonical root", () => {
    const { store, dir } = harness();
    const rootA = join(dir, "team-a");
    const rootB = join(dir, "team-b");
    const source = store.workflowSources.register({ canonicalRoot: rootA, name: "team" });
    expect(source.id.startsWith("wfs_")).toBe(true);
    expect(store.workflowSources.list().map((row) => row.id)).toEqual([source.id]);
    expect(store.workflowSources.findByCanonicalRoot(rootA)?.id).toBe(source.id);
    expect(store.workflowSources.get(source.id)?.name).toBe("team");

    // Re-registering one active root is idempotent and updates the label.
    const again = store.workflowSources.register({ canonicalRoot: rootA, name: "renamed" });
    expect(again.id).toBe(source.id);
    expect(again.name).toBe("renamed");

    const binding = store.workflowSources.attach({
      projectId: "p1",
      sourceId: source.id,
      alias: "team",
    });
    const relinked = store.workflowSources.relink({
      sourceId: source.id,
      canonicalRoot: rootB,
    });
    expect(relinked.id).toBe(source.id);
    expect(relinked.canonicalRoot).toBe(rootB);
    expect(store.workflowSources.getBinding(binding.id)?.id).toBe(binding.id);
    expect(store.workflowSources.getBinding(binding.id)?.layoutRevision).toBe(
      binding.layoutRevision + 1,
    );

    const other = store.workflowSources.register({ canonicalRoot: rootA });
    expect(
      failure(() => store.workflowSources.relink({ sourceId: source.id, canonicalRoot: rootA }))
        .code,
    ).toBe("E_CONFLICT");
    expect(failure(() => store.workflowSources.remove(source.id)).code).toBe("E_CONFLICT");
    store.workflowSources.detach("p1", binding.id);
    store.workflowSources.remove(source.id);
    expect(store.workflowSources.list().map((row) => row.id)).toEqual([other.id]);
    expect(store.workflowSources.get(source.id)?.removedAt).not.toBeNull();
    expect(
      failure(() => store.workflowSources.relink({ sourceId: source.id, canonicalRoot: rootB }))
        .code,
    ).toBe("E_NOT_FOUND");

    // Re-registering the removed root revives the same stable source id.
    const revived = store.workflowSources.register({ canonicalRoot: rootB, name: "back" });
    expect(revived.id).toBe(source.id);
    expect(revived.removedAt).toBeNull();
    expect(revived.name).toBe("back");
  });

  it("attaches one source to multiple projects and keeps aliases/binding ids per project", () => {
    const { store, dir } = harness();
    const source = store.workflowSources.register({ canonicalRoot: join(dir, "shared") });
    const onP1 = store.workflowSources.attach({
      projectId: "p1",
      sourceId: source.id,
      alias: "team",
    });
    const onP2 = store.workflowSources.attach({
      projectId: "p2",
      sourceId: source.id,
      alias: "team",
      editMode: "read-only",
      enabled: false,
    });
    expect(onP1.id).not.toBe(onP2.id);
    expect(onP1.id.startsWith("wfsb_")).toBe(true);
    expect(
      store.workflowSources.listBindingsForSource(source.id).map((row) => row.projectId),
    ).toEqual(["p1", "p2"]);
    expect(
      failure(() =>
        store.workflowSources.attach({ projectId: "p1", sourceId: source.id, alias: "other" }),
      ).code,
    ).toBe("E_CONFLICT");
    const second = store.workflowSources.register({ canonicalRoot: join(dir, "second") });
    expect(
      failure(() =>
        store.workflowSources.attach({ projectId: "p1", sourceId: second.id, alias: "team" }),
      ).code,
    ).toBe("E_CONFLICT");
    for (const alias of ["builtin", "Bad", "a:b", "", "a".repeat(64)]) {
      expect(
        failure(() => store.workflowSources.attach({ projectId: "p1", sourceId: second.id, alias }))
          .code,
      ).toBe("E_VALIDATION");
    }

    const renamed = store.workflowSources.updateBinding({
      projectId: "p1",
      bindingId: onP1.id,
      alias: "automation",
      editMode: "read-only",
    });
    expect(renamed.id).toBe(onP1.id);
    expect(renamed.alias).toBe("automation");
    expect(renamed.editMode).toBe("read-only");
    expect(renamed.layoutRevision).toBe(onP1.layoutRevision + 1);
    expect(store.workflowSources.getActiveBinding("p1", onP1.id)?.alias).toBe("automation");
    expect(store.workflowSources.getBindingByAlias("p1", "team")).toBeNull();
    expect(store.workflowSources.getBindingByAlias("p1", "automation")?.id).toBe(onP1.id);
    // Cross-project reads do not leak a binding.
    expect(store.workflowSources.getActiveBinding("p2", onP1.id)).toBeNull();
    expect(
      failure(() =>
        store.workflowSources.updateBinding({ projectId: "p2", bindingId: onP1.id, alias: "x" }),
      ).code,
    ).toBe("E_NOT_FOUND");
  });

  it("maintains exactly one default binding and protects built-in invariants", () => {
    const { store, dir } = harness();
    const builtin = store.workflowSources.ensureBuiltInBinding("p1");
    const source = store.workflowSources.register({ canonicalRoot: join(dir, "ext") });
    const external = store.workflowSources.attach({
      projectId: "p1",
      sourceId: source.id,
      alias: "team",
    });
    expect(external.isDefault).toBe(false);
    expect(store.workflowSources.getBinding(builtin.id)?.isDefault).toBe(true);

    const promoted = store.workflowSources.updateBinding({
      projectId: "p1",
      bindingId: external.id,
      isDefault: true,
    });
    expect(promoted.isDefault).toBe(true);
    expect(store.workflowSources.getBinding(builtin.id)?.isDefault).toBe(false);
    expect(
      failure(() =>
        store.workflowSources.updateBinding({
          projectId: "p1",
          bindingId: external.id,
          isDefault: false,
        }),
      ).code,
    ).toBe("E_CONFLICT");
    expect(
      failure(() =>
        store.workflowSources.updateBinding({
          projectId: "p1",
          bindingId: builtin.id,
          alias: "x",
        }),
      ).code,
    ).toBe("E_CONFLICT");
    expect(
      failure(() =>
        store.workflowSources.updateBinding({
          projectId: "p1",
          bindingId: builtin.id,
          enabled: false,
        }),
      ).code,
    ).toBe("E_CONFLICT");
    expect(
      failure(() =>
        store.workflowSources.updateBinding({
          projectId: "p1",
          bindingId: builtin.id,
          editMode: "read-only",
        }),
      ).code,
    ).toBe("E_CONFLICT");

    // Detaching the default external restores the built-in as the default.
    const detached = store.workflowSources.detach("p1", external.id);
    expect(detached.detachedAt).not.toBeNull();
    expect(store.workflowSources.getBinding(builtin.id)?.isDefault).toBe(true);
    expect(store.workflowSources.listBindingsForProject("p1").map((row) => row.id)).toEqual([
      builtin.id,
    ]);
    expect(
      store.workflowSources
        .listBindingsForProject("p1", { includeDetached: true })
        .map((row) => row.id),
    ).toEqual([builtin.id, external.id]);
    expect(failure(() => store.workflowSources.detach("p1", builtin.id)).code).toBe("E_CONFLICT");

    // Re-attaching after detach mints a fresh stable binding id.
    const reattached = store.workflowSources.attach({
      projectId: "p1",
      sourceId: source.id,
      alias: "team",
    });
    expect(reattached.id).not.toBe(external.id);
    expect(reattached.isDefault).toBe(false);

    // Removing a product detaches its external bindings and keeps built-in default.
    store.workflowSources.updateBinding({
      projectId: "p1",
      bindingId: reattached.id,
      isDefault: true,
    });
    store.projects.remove("p1");
    const builtinAfter = store.workflowSources.getBinding(builtin.id);
    expect(builtinAfter?.isDefault).toBe(true);
    expect(store.workflowSources.getBinding(reattached.id)?.detachedAt).not.toBeNull();
  });

  it("persists run source provenance and rejects unknown or cross-project bindings", () => {
    const { store, dir } = harness();
    const source = store.workflowSources.register({ canonicalRoot: join(dir, "ext") });
    const onP1 = store.workflowSources.attach({
      projectId: "p1",
      sourceId: source.id,
      alias: "team",
    });
    const onP2 = store.workflowSources.attach({
      projectId: "p2",
      sourceId: source.id,
      alias: "other",
    });
    const runId = createRun(store, {
      bindingId: onP1.id,
      sourceId: source.id,
      alias: "team",
    });
    const run = store.runs.get(runId);
    expect(run).toMatchObject({
      workflowId: "review",
      sourceBindingId: onP1.id,
      workflowSourceId: source.id,
      workflowRelativePath: "workflows/review.json",
      sourceAlias: "team",
      sourceBundleDigest: "digest-a",
      sourceSnapshotId: "exec-a",
    });
    const listed = store.runs.list({ projectId: "p1", limit: 50 }).items[0];
    expect(listed).toMatchObject({
      sourceBindingId: onP1.id,
      workflowSourceId: source.id,
      workflowRelativePath: "workflows/review.json",
      sourceAlias: "team",
      sourceBundleDigest: "digest-a",
      sourceSnapshotId: "exec-a",
    });

    expect(failure(() => createRun(store, { bindingId: onP2.id })).code).toBe("E_VALIDATION");
    expect(failure(() => createRun(store, { bindingId: "wfsb_missing" })).code).toBe(
      "E_VALIDATION",
    );

    // Detached bindings stay valid provenance for already-accepted child work.
    store.workflowSources.detach("p2", onP2.id);
    const childRun = createRun(store, {
      projectId: "p2",
      bindingId: onP2.id,
      sourceId: source.id,
    });
    expect(store.runs.get(childRun)?.sourceBindingId).toBe(onP2.id);
  });

  it("partitions history, filters cursors, archives and prunes per source binding", () => {
    const { store, dir, clock } = harness();
    const sourceA = store.workflowSources.register({ canonicalRoot: join(dir, "a") });
    const sourceB = store.workflowSources.register({ canonicalRoot: join(dir, "b") });
    const builtin = store.workflowSources.ensureBuiltInBinding("p1");
    const bindA = store.workflowSources.attach({
      projectId: "p1",
      sourceId: sourceA.id,
      alias: "alpha",
    });
    const bindB = store.workflowSources.attach({
      projectId: "p1",
      sourceId: sourceB.id,
      alias: "beta",
    });

    const builtinRun = createRun(store);
    const runA1 = createRun(store, { bindingId: bindA.id, sourceId: sourceA.id, alias: "alpha" });
    clock.advance(1000);
    const runA2 = createRun(store, { bindingId: bindA.id, sourceId: sourceA.id, alias: "alpha" });
    clock.advance(1000);
    const runB = createRun(store, { bindingId: bindB.id, sourceId: sourceB.id, alias: "beta" });

    expect(
      store.runs
        .list({ projectId: "p1", workflowId: "review", sourceBindingId: "builtin", limit: 50 })
        .items.map((row) => row.id),
    ).toEqual([builtinRun]);
    expect(
      store.runs
        .list({ projectId: "p1", workflowId: "review", sourceBindingId: bindA.id, limit: 50 })
        .items.map((row) => row.id),
    ).toEqual([runA2, runA1]);
    expect(
      store.runs
        .list({ projectId: "p1", workflowId: "review", sourceBindingId: bindB.id, limit: 50 })
        .items.map((row) => row.id),
    ).toEqual([runB]);
    expect(
      store.runs
        .list({ projectId: "p1", workflowId: "review", sourceBindingId: builtin.id, limit: 50 })
        .items.map((row) => row.id),
    ).toEqual([builtinRun]);

    // Source-filtered cursors carry their selector and reject reuse with another one.
    const pageA = store.runs.list({
      projectId: "p1",
      workflowId: "review",
      sourceBindingId: bindA.id,
      limit: 1,
    });
    expect(pageA.nextCursor).not.toBeNull();
    const secondA = store.runs.list({
      projectId: "p1",
      workflowId: "review",
      sourceBindingId: bindA.id,
      limit: 1,
      cursor: pageA.nextCursor ?? "",
    });
    expect(secondA.items.map((row) => row.id)).toEqual([runA1]);
    expect(
      failure(() =>
        store.runs.list({
          projectId: "p1",
          workflowId: "review",
          sourceBindingId: bindB.id,
          limit: 1,
          cursor: pageA.nextCursor ?? "",
        }),
      ).code,
    ).toBe("E_VALIDATION");

    // Summaries keep identical bare ids in different sources separate.
    const summaries = store.runs.workflowSummaries("p1");
    expect(summaries.map((row) => row.sourceBindingId ?? null).sort()).toEqual(
      [null, bindA.id, bindA.id, bindB.id].sort(),
    );

    for (const runId of [builtinRun, runA1, runA2, runB]) finish(store, runId);
    store.runs.archiveWorkflow("p1", "review", bindA.id);
    expect(
      store.runs
        .list({ archived: true, limit: 50 })
        .items.map((row) => row.id)
        .sort(),
    ).toEqual([runA1, runA2].sort());
    store.runs.archiveWorkflow("p1", "review", "builtin");
    expect(
      store.runs
        .list({ archived: true, limit: 50 })
        .items.map((row) => row.id)
        .sort(),
    ).toEqual([builtinRun, runA1, runA2].sort());
    store.runs.archiveWorkflow("p1", "review");
    expect(store.runs.list({ archived: true, limit: 50 }).items).toHaveLength(4);

    // Probe pruning is binding-scoped too.
    clock.advance(1000);
    const probeBuiltin = createRun(store, { kind: "poll_probe" });
    clock.advance(1000);
    let probeAOld: RunId = "" as RunId;
    for (let index = 0; index < 2; index += 1) {
      clock.advance(1000);
      const probe = createRun(store, {
        workflowId: "polled",
        kind: "poll_probe",
        bindingId: bindA.id,
        sourceId: sourceA.id,
      });
      if (index === 0) probeAOld = probe;
    }
    clock.advance(1000);
    createRun(store, {
      workflowId: "polled",
      kind: "poll_probe",
      bindingId: bindB.id,
      sourceId: sourceB.id,
    });
    expect(store.runs.pruneProbeRuns("p1", "polled", 1, bindA.id)).toBe(1);
    expect(store.runs.get(probeAOld)).toBeNull();
    expect(store.runs.get(probeBuiltin)).not.toBeNull();
    expect(
      store.runs.list({ projectId: "p1", workflowId: "polled", includeProbeRuns: true, limit: 50 })
        .items,
    ).toHaveLength(2);
  });
});
