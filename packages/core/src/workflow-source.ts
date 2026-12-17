import type { Brand } from "./ids.js";

/**
 * Workflow source identity. Project identity, workflow source identity and
 * execution workspace are distinct: a workflow is addressed by
 * (projectId, sourceBindingId, workflowId). The schema workflow `id` never
 * carries a source qualifier; `alias:workflowId` is CLI presentation only.
 */
export type WorkflowSourceId = Brand<string, "WorkflowSourceId">;
export type WorkflowSourceBindingId = Brand<string, "WorkflowSourceBindingId">;

/** Sentinel binding id for the built-in project source when no registry row exists. */
export const BUILT_IN_SOURCE_BINDING_ID = "builtin";

/** Reserved project-local alias for the built-in source; never assignable. */
export const BUILT_IN_SOURCE_ALIAS = "builtin";

export const SOURCE_MANIFEST_FILE = "devchestra-source.json";

/** Project-local source aliases: one lowercase slug segment, no colon. */
export const WORKFLOW_SOURCE_ALIAS_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/u;

export function isWorkflowSourceAlias(value: unknown): value is string {
  return (
    typeof value === "string" &&
    WORKFLOW_SOURCE_ALIAS_PATTERN.test(value) &&
    value !== BUILT_IN_SOURCE_ALIAS
  );
}

export type WorkflowSourceKind = "local-checkout";
export type ProjectWorkflowSourceKind = "builtin" | "local-checkout";
export type WorkflowSourceEditMode = "editable" | "read-only";

/** Versioned source manifest (`devchestra-source.json` at the source root). */
export interface WorkflowSourceManifest {
  version: 1;
  /** POSIX path relative to the source root, e.g. "workflows". */
  workflowsDir: string;
  /** POSIX paths relative to the source root that form the frozen bundle. */
  bundlePaths: string[];
}

/** Compound internal identity of one workflow in one project. */
export interface WorkflowRef {
  projectId: string;
  /** Null (or the built-in sentinel) selects the built-in project source. */
  sourceBindingId: string | null;
  workflowId: string;
}

/**
 * Immutable source provenance recorded on a run at creation time. Historical
 * labels (alias, relative path) are snapshots: they stay meaningful after the
 * binding is renamed, detached or the source removed.
 */
export interface WorkflowRunSourceProvenance {
  sourceBindingId?: string | null;
  workflowSourceId?: string | null;
  workflowRelativePath?: string | null;
  sourceAlias?: string | null;
  bundleDigest?: string | null;
  snapshotId?: string | null;
}

/** CLI presentation only: `alias:workflowId`. Never a schema workflow id. */
export function formatQualifiedWorkflowId(alias: string, workflowId: string): string {
  return `${alias}:${workflowId}`;
}

export function parseQualifiedWorkflowId(
  value: string,
): { alias: string; workflowId: string } | null {
  const cut = value.indexOf(":");
  if (cut <= 0) return null;
  const alias = value.slice(0, cut);
  const workflowId = value.slice(cut + 1);
  if (!isWorkflowSourceAlias(alias)) return null;
  if (!/^[a-z0-9-]{1,64}$/u.test(workflowId)) return null;
  return { alias, workflowId };
}

/**
 * Presentation key for project-local state (workflow groups). Built-in
 * workflows keep their historic bare-id key; external workflows are prefixed
 * with their binding id so two sources shipping `review.json` never merge.
 */
export function workflowGroupKey(ref: {
  sourceBindingId: string | null | undefined;
  workflowId: string;
}): string {
  const bindingId = ref.sourceBindingId;
  if (
    bindingId === null ||
    bindingId === undefined ||
    bindingId === "" ||
    bindingId === BUILT_IN_SOURCE_BINDING_ID
  ) {
    return ref.workflowId;
  }
  return `${bindingId}:${ref.workflowId}`;
}

export function parseWorkflowGroupKey(
  key: string,
): { sourceBindingId: string | null; workflowId: string } | null {
  const cut = key.lastIndexOf(":");
  if (cut === -1) {
    return /^[a-z0-9-]{1,64}$/u.test(key) ? { sourceBindingId: null, workflowId: key } : null;
  }
  const sourceBindingId = key.slice(0, cut);
  const workflowId = key.slice(cut + 1);
  if (sourceBindingId.length === 0 || sourceBindingId.length > 128) return null;
  if (!/^[a-z0-9-]{1,64}$/u.test(workflowId)) return null;
  return { sourceBindingId, workflowId };
}

export function isBuiltInBindingId(bindingId: string | null | undefined): boolean {
  return (
    bindingId === null ||
    bindingId === undefined ||
    bindingId === "" ||
    bindingId === BUILT_IN_SOURCE_BINDING_ID
  );
}
