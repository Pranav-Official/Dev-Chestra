import { DevChestraError } from "@devchestra/core";
import { type Engine, freezeWorkflowBundle, type WorkflowResolver } from "@devchestra/engine";
import { type BrowserWebhookPorts, WorkflowBundleService } from "@devchestra/server";
import type { Store } from "@devchestra/store";
import { notice } from "./output.js";
import { createCliWorkflowResolver } from "./workflow.js";

/**
 * Webhook launch, queue pump and transitive freeze, composed from the CLI's engine
 * and store. The server never imports the engine: it receives these ports.
 * External triggers arm through the shared bundle service (`prepareArmed`)
 * and launch with the armed provenance, so deliveries always run the frozen
 * bundle captured at arm time.
 */
export function createWebhookPorts(
  store: Store,
  engine: Engine,
  dataDir?: string,
): BrowserWebhookPorts {
  const prepareArmed: BrowserWebhookPorts["freeze"]["prepareArmed"] = async (input) => {
    if (dataDir === undefined) {
      throw new DevChestraError(
        "E_WORKFLOW_INVALID",
        "External webhook triggers require a data directory to freeze workflow bundles.",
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
          delivery: input.delivery,
        });
        if (!launched.ok) throw launched.error;
        const { runId, duplicate, completion } = launched.value;
        void completion.then(undefined, (error: unknown) => {
          notice(
            `webhook run ${runId} launch failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
        return { runId, duplicate, completion };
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
