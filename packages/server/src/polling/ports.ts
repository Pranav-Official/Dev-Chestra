import type { JsonObject, RunWorkspaceSelection } from "@devchestra/core";
import type { NormalizedWorkflow, PollProbe, PollProbeOutput } from "@devchestra/schema";
import type { PollTriggersApi, RunsApi } from "@devchestra/store";

/**
 * Frozen external-source provenance carried from arm time to probe/launch
 * time. Plain JSON: persisted with the poller row and translated to the
 * engine's probe/launch inputs by the CLI wiring. Absent for built-in
 * pollers, whose probes keep the legacy no-provenance path.
 */
export interface PollSourceProvenance {
  readonly sourceBindingId: string;
  readonly workflowId: string;
  readonly workflowSourceId?: string | null;
  readonly sourceAlias?: string | null;
  readonly bundleDigest: string;
  readonly executionRevision: string;
  readonly layoutVersion?: number;
  readonly workflowRelativePath?: string | null;
}

/** A run a poll tick asks the engine to queue. Always a new worktree. */
export interface PollRunCommand {
  readonly projectId: string;
  readonly workflowId: string;
  readonly snapshot: NormalizedWorkflow;
  readonly snapshotRaw: string;
  readonly params: JsonObject;
  readonly workspace: RunWorkspaceSelection;
  /** The armed transitive child bundle. Passing it keeps the run on the armed revision. */
  readonly workflowDependencies: Readonly<Record<string, unknown>>;
  /** Explicit external source selector; absent for built-in pollers. */
  readonly sourceBindingId?: string;
  /** Frozen armed provenance for external pollers; absent for built-in ones. */
  readonly sourceProvenance?: PollSourceProvenance;
}

export interface PollRunLaunch {
  readonly runId: string;
  readonly duplicate: boolean;
  /** Settles when the run finishes. Ticks never await it. */
  readonly completion: Promise<unknown>;
}

/** One probe run. Mirrors the engine's probe input; the server never imports the engine. */
export interface PollProbeCommand {
  readonly projectId: string;
  readonly workflowId: string;
  /** Armed snapshot the tick probes; its start node carries the params under test. */
  readonly snapshot: NormalizedWorkflow;
  /** Explicit external source selector; absent for built-in pollers. */
  readonly sourceBindingId?: string;
  /** Frozen armed provenance: probes run from the armed bundle, never live source. */
  readonly sourceProvenance?: PollSourceProvenance;
  /** The start.polling probe. Read from the snapshot by the caller. */
  readonly probe: PollProbe;
  /**
   * Where the probe runs. `project` is the registered project root with no
   * checkout and no worktree; `worktree` is a fresh worktree per tick.
   */
  readonly workspace: "project" | "worktree";
  /** Probe deadline in milliseconds. The caller keeps it below the interval. */
  readonly timeoutMs: number;
  /** Probe node timeout in minutes. */
  readonly timeoutMin?: number;
}

export interface PollProbeOutcome {
  readonly runId: string;
  readonly raw: PollProbeOutput;
  readonly durationMs: number;
}

/** Engine access for poll ticks. `launch` and `probe` throw the engine's error when refused. */
export interface BrowserPollRunPort {
  launch(input: PollRunCommand): Promise<PollRunLaunch>;
  probe(input: PollProbeCommand): Promise<PollProbeOutcome>;
  /** Starts queued runs that fit under a changed concurrency limit. */
  pumpQueue(): void;
}

/** Options for the built-in (definition-only) freeze. */
export interface PollFreezeOptions {
  /** Explicit external selector; omitted selects the built-in source. */
  readonly sourceBindingId?: string | null;
  readonly alias?: string | null;
}

/** Input for preparing one external armed revision from its frozen bundle. */
export interface PollPrepareArmedInput {
  readonly projectId: string;
  readonly projectKind: "git" | "folder";
  readonly workflowId: string;
  /** Stable external binding id (never the built-in sentinel). */
  readonly sourceBindingId: string;
  readonly sourceId: string | null;
  readonly alias: string | null;
  /** Canonical local source root, resolved by the registry service. */
  readonly sourceRoot: string;
  /**
   * True at arm/refresh: publish the canonical bundle and retain it.
   * False for status staleness checks and probe-now: capture and digest only.
   */
  readonly publish: boolean;
}

/** One prepared external armed revision: staged root, child definitions, assets. */
export interface PreparedPollBundle {
  readonly snapshot: NormalizedWorkflow;
  readonly snapshotRaw: string;
  /** Transitive child definitions from the staged bundle (id -> snapshot). */
  readonly bundle: Record<string, unknown>;
  readonly bundleDigest: string;
  readonly executionRevision: string;
  readonly provenance: PollSourceProvenance;
}

/** Bundle retention bookkeeping, backed by the store's bundle registry. */
export interface PollBundleRetentionPort {
  retain(digest: string, ownerKind: string, ownerId: string): void;
  release(digest: string, ownerKind: string, ownerId: string): void;
}

/**
 * The transitive child freeze the engine runs for a managed run. Arm and refresh
 * call it so the armed bundle matches what a real run would freeze. Resolves to
 * the id -> normalized snapshot map.
 *
 * `prepareArmed` is the external-source path: it runs the shared bundle
 * service (staged capture of definitions, prompts and declared assets) and
 * returns the frozen bundle metadata. When it is absent, external pollers
 * are refused rather than silently armed from definition-only freezes.
 */
export interface BrowserPollFreezePort {
  freeze(
    projectId: string,
    workflowId: string,
    snapshot: NormalizedWorkflow,
    options?: PollFreezeOptions,
  ): Promise<Record<string, unknown>>;
  prepareArmed?(input: PollPrepareArmedInput): Promise<PreparedPollBundle>;
}

/** Resolved source identity for one trigger operation (registry service port). */
export interface PollSourceResolution {
  readonly kind: "builtin" | "local-checkout";
  /** Binding row id; for built-in this is the built-in row (or null pre-registry). */
  readonly bindingId: string | null;
  readonly sourceId: string | null;
  readonly alias: string | null;
  readonly enabled: boolean;
  readonly root: string;
  readonly missing: boolean;
}

/** Narrow registry port the polling service needs; implemented by the source service. */
export interface PollSourceResolverPort {
  resolve(
    project: {
      readonly id: string;
      readonly path: string;
      readonly kind: "git" | "folder";
      readonly missing: boolean;
    },
    sourceBindingId?: string | null,
  ): PollSourceResolution;
}

/** Everything the polling surface needs from the composition root. */
export interface BrowserPollPorts {
  /** The store, narrowed to the poll trigger and probe-run purge APIs. */
  readonly store: {
    readonly pollTriggers: PollTriggersApi;
    readonly runs: Pick<RunsApi, "deleteProbeRun" | "pruneProbeRuns">;
  };
  readonly runs: BrowserPollRunPort;
  readonly freeze: BrowserPollFreezePort;
  /** Armed external bundles stay retained while their poller row exists. */
  readonly bundles?: PollBundleRetentionPort;
}
