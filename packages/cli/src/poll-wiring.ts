import { DevChestraError } from "@devchestra/core";
import { type Engine, freezeWorkflowBundle, type WorkflowResolver } from "@devchestra/engine";
import { type BrowserPollPorts, PollScheduler, WorkflowBundleService } from "@devchestra/server";
import type { Store } from "@devchestra/store";
import { createCliWorkflowResolver } from "./workflow.js";

/**
 * Polling trigger ports, composed from the CLI's engine and store. The server
 * never imports the engine: it receives these ports. Next to
 * createWebhookPorts, which does the same for webhook deliveries.
 * External pollers arm/probe through the shared bundle service: probes run
 * from the armed bundle digest, never the live checkout.
 */
export function createPollPorts(store: Store, engine: Engine, dataDir?: string): BrowserPollPorts {
  const prepareArmed: BrowserPollPorts["freeze"]["prepareArmed"] = async (input) => {
    if (dataDir === undefined) {
      throw new DevChestraError(
        "E_WORKFLOW_INVALID",
        "External polling triggers require a data directory to freeze workflow bundles.",
      );
    }
    const prepared = await new WorkflowBundleService({ dataDir, store }).prepareExecution({
      sourceRoot: input.sourceRoot,
      workflowId: input.workflowId,
      bindingId: input.sourceBindingId,
      sourceId: input.sourceId,
      alias: input.alias,
      projectKind: input.projectKind,
      publish: input.publish,
    });
    return {
      snapshot: prepared.root.normalized,
      snapshotRaw: prepared.root.text,
      bundle: prepared.dependencies,
      bundleDigest: prepared.bundleDigest,
      executionRevision: prepared.executionRevision,
      provenance: prepared.provenance,
    };
  };
  return {
    store,
    runs: {
      async launch(input) {
        const launched = await engine.launch({
          projectId: input.projectId,
          workflowId: input.workflowId,
          snapshot: input.snapshot,
          snapshotRaw: input.snapshotRaw,
          params: input.params,
          workspace: input.workspace,
          workflowDependencies: input.workflowDependencies,
          ...(input.sourceBindingId === undefined
            ? {}
            : { sourceBindingId: input.sourceBindingId }),
          ...(input.sourceProvenance === undefined
            ? {}
            : { sourceProvenance: input.sourceProvenance }),
        });
        if (!launched.ok) throw launched.error;
        const { runId, duplicate, completion } = launched.value;
        void completion.then(undefined, (error: unknown) => {
          // Poll ticks never await launches; surface failures instead of
          // leaving an unobserved rejection behind.
          void error;
        });
        return { runId, duplicate, completion };
      },
      async probe(input) {
        const result = await engine.probe({
          projectId: input.projectId,
          workflowId: input.workflowId,
          snapshot: input.snapshot,
          probe: input.probe,
          workspace: input.workspace,
          timeoutMs: input.timeoutMs,
          ...(input.timeoutMin === undefined ? {} : { timeoutMin: input.timeoutMin }),
          ...(input.sourceBindingId === undefined
            ? {}
            : { sourceBindingId: input.sourceBindingId }),
          ...(input.sourceProvenance === undefined
            ? {}
            : { sourceProvenance: input.sourceProvenance }),
        });
        if (!result.ok) throw result.error;
        return result.value;
      },
      pumpQueue: () => engine.pumpQueue(),
    },
    freeze: {
      // Same walk the engine runs for a managed launch, reading children from the project.
      async freeze(projectId, workflowId, snapshot) {
        const frozen = await freezeWorkflowBundle({
          projectId,
          rootSnapshot: snapshot,
          rootWorkflowId: workflowId,
          resolver: createCliWorkflowResolver(store) as WorkflowResolver,
        });
        return frozen.bundle;
      },
      prepareArmed,
    },
    bundles: {
      retain: (digest, ownerKind, ownerId) =>
        store.workflowBundles.retain(digest, ownerKind, ownerId),
      release: (digest, ownerKind, ownerId) =>
        store.workflowBundles.release(digest, ownerKind, ownerId),
    },
  };
}

/**
 * The polling timer. Created after the engine starts and stopped on shutdown;
 * the server process owns it while serving.
 */
export function createPollScheduler(ports: BrowserPollPorts): PollScheduler {
  return new PollScheduler({ ports });
}
