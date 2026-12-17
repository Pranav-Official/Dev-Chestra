import type { JsonObject, RunWorkspaceSelection } from "@devchestra/core";
import type { NormalizedWorkflow } from "@devchestra/schema";
import type { ExecutionSettingsApi, WebhookSettingsApi, WebhooksApi } from "@devchestra/store";

/** Identity and armed revision of one accepted webhook delivery. */
export interface WebhookRunDelivery {
  readonly hookId: string;
  /** Absent when the provider sent no delivery ID: no dedupe, but the armed check still runs. */
  readonly deliveryId?: string;
  /** sha256 of the raw body, lowercase hex. */
  readonly fingerprint: string;
  readonly armedRevision: string;
}

/**
 * Frozen external-source provenance carried from arm time to launch time.
 * Plain JSON: persisted with the trigger row and translated to the engine's
 * launch input by the CLI wiring. Absent for built-in triggers, whose runs
 * keep the legacy no-provenance path byte-for-byte.
 */
export interface TriggerSourceProvenance {
  readonly sourceBindingId: string;
  readonly workflowId: string;
  readonly workflowSourceId?: string | null;
  readonly sourceAlias?: string | null;
  readonly bundleDigest: string;
  readonly executionRevision: string;
  readonly layoutVersion?: number;
  readonly workflowRelativePath?: string | null;
}

/** A run the webhook ingress asks the engine to queue. Always a new worktree. */
export interface WebhookRunCommand {
  readonly projectId: string;
  readonly workflowId: string;
  readonly snapshot: NormalizedWorkflow;
  readonly snapshotRaw: string;
  readonly params: JsonObject;
  readonly workspace: RunWorkspaceSelection;
  /** The armed transitive child bundle. Passing it keeps the run on the armed revision. */
  readonly workflowDependencies: Readonly<Record<string, unknown>>;
  /** Explicit external source selector; absent for built-in triggers. */
  readonly sourceBindingId?: string;
  /** Frozen armed provenance for external triggers; absent for built-in ones. */
  readonly sourceProvenance?: TriggerSourceProvenance;
  readonly delivery: WebhookRunDelivery;
}

export interface WebhookRunLaunch {
  readonly runId: string;
  readonly duplicate: boolean;
  /** Settles when the run finishes. The ingress never awaits it. */
  readonly completion: Promise<unknown>;
}

/** Engine access for webhook runs. `launch` throws the engine's DevChestraError when refused. */
export interface BrowserWebhookRunPort {
  launch(input: WebhookRunCommand): Promise<WebhookRunLaunch>;
  /** Starts queued runs that fit under a changed concurrency limit. */
  pumpQueue(): void;
}

/** Options for the built-in (definition-only) freeze. */
export interface FreezeOptions {
  /** Explicit external selector; omitted selects the built-in source. */
  readonly sourceBindingId?: string | null;
  readonly alias?: string | null;
}

/** Input for preparing one external armed revision from its frozen bundle. */
export interface PrepareArmedInput {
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
   * False for status staleness checks: capture and digest only.
   */
  readonly publish: boolean;
}

/** One prepared external armed revision: staged root, child definitions, assets. */
export interface PreparedArmedBundle {
  readonly snapshot: NormalizedWorkflow;
  readonly snapshotRaw: string;
  /** Transitive child definitions from the staged bundle (id -> snapshot). */
  readonly bundle: Record<string, unknown>;
  readonly bundleDigest: string;
  readonly executionRevision: string;
  readonly provenance: TriggerSourceProvenance;
}

/** Bundle retention bookkeeping, backed by the store's bundle registry. */
export interface TriggerBundleRetentionPort {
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
 * returns the frozen bundle metadata. When it is absent, external triggers
 * are refused rather than silently armed from definition-only freezes.
 */
export interface BrowserWebhookFreezePort {
  freeze(
    projectId: string,
    workflowId: string,
    snapshot: NormalizedWorkflow,
    options?: FreezeOptions,
  ): Promise<Record<string, unknown>>;
  prepareArmed?(input: PrepareArmedInput): Promise<PreparedArmedBundle>;
}

/** Resolved source identity for one trigger operation (registry service port). */
export interface TriggerSourceResolution {
  readonly kind: "builtin" | "local-checkout";
  /** Binding row id; for built-in this is the built-in row (or null pre-registry). */
  readonly bindingId: string | null;
  readonly sourceId: string | null;
  readonly alias: string | null;
  readonly enabled: boolean;
  readonly root: string;
  readonly missing: boolean;
}

/** Narrow registry port the trigger services need; implemented by the source service. */
export interface TriggerSourceResolverPort {
  resolve(
    project: {
      readonly id: string;
      readonly path: string;
      readonly kind: "git" | "folder";
      readonly missing: boolean;
    },
    sourceBindingId?: string | null,
  ): TriggerSourceResolution;
}

/** Everything the webhook surface needs from the composition root. */
export interface BrowserWebhookPorts {
  /** The store, narrowed to the webhook, execution and webhook-settings APIs. */
  readonly store: {
    readonly webhooks: WebhooksApi;
    readonly executionSettings: ExecutionSettingsApi;
    readonly webhookSettings: WebhookSettingsApi;
  };
  readonly runs: BrowserWebhookRunPort;
  readonly freeze: BrowserWebhookFreezePort;
  /** Armed external bundles stay retained while their trigger row exists. */
  readonly bundles?: TriggerBundleRetentionPort;
}
