import {
  BUILT_IN_SOURCE_ALIAS,
  WORKFLOW_SOURCE_ALIAS_PATTERN,
  type WorkflowSourceManifest,
} from "@devchestra/core";
import { epochMsSchema } from "./primitives.js";
import { z } from "./zod.js";

const strict = z.strictObject;

/** Opaque store-minted ids (`wfs_…` sources, `wfsb_…` bindings); loose bound for test ids. */
export const workflowSourceIdSchema = z.string().min(1).max(128);
export const workflowSourceBindingIdSchema = z.string().min(1).max(128);
export const sourceBindingIdQuerySchema = workflowSourceBindingIdSchema.optional();

export const workflowSourceAliasSchema = z
  .string()
  .regex(WORKFLOW_SOURCE_ALIAS_PATTERN, "Source alias must be a lowercase slug")
  .refine(
    (value) => value !== BUILT_IN_SOURCE_ALIAS,
    "Source alias is reserved for the built-in source",
  );

const cleanRelativePath = (value: string): boolean =>
  value.length > 0 &&
  value.length <= 512 &&
  !value.startsWith("/") &&
  !value.includes("\\") &&
  !value.includes("\0") &&
  value.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== "..");

const hasReservedGitSegment = (value: string): boolean => value.split("/").includes(".git");

export const workflowSourceManifestSchema = strict({
  version: z.literal(1),
  workflowsDir: z
    .string()
    .refine(
      (value) => cleanRelativePath(value) && !hasReservedGitSegment(value),
      "workflowsDir must be a clean relative path below the source root",
    ),
  bundlePaths: z
    .array(
      z
        .string()
        .refine(
          (value) => (value === "." || cleanRelativePath(value)) && !hasReservedGitSegment(value),
          "bundle paths must be clean relative paths inside the source root",
        ),
    )
    .min(1)
    .max(64),
}).superRefine((manifest, ctx) => {
  const seen = new Set<string>();
  for (const [index, entry] of manifest.bundlePaths.entries()) {
    const key = entry.toLowerCase();
    if (seen.has(key)) {
      ctx.addIssue({
        code: "custom",
        path: ["bundlePaths", index],
        message: "bundlePaths must not contain duplicates or case-colliding paths",
      });
    }
    seen.add(key);
  }
  const covered = manifest.bundlePaths.some(
    (entry) =>
      entry === "." ||
      manifest.workflowsDir === entry ||
      manifest.workflowsDir.startsWith(`${entry}/`),
  );
  if (!covered) {
    ctx.addIssue({
      code: "custom",
      path: ["workflowsDir"],
      message: "workflowsDir must be covered by bundlePaths",
    });
  }
}) as unknown as z.ZodType<WorkflowSourceManifest>;

export type WorkflowSourceHealth = "ok" | "missing" | "invalid-manifest" | "missing-workflows-dir";

export interface WorkflowSourceView {
  id: string;
  kind: "local-checkout";
  name: string | null;
  canonicalRoot: string;
  missing: boolean;
  health: WorkflowSourceHealth;
  manifest: WorkflowSourceManifest | null;
  /** POSIX workflows directory relative to the source root. */
  workflowsDir: string;
  createdAt: number;
  updatedAt: number;
}

export const workflowSourceViewSchema = strict({
  id: workflowSourceIdSchema,
  kind: z.literal("local-checkout"),
  name: z.string().nullable(),
  canonicalRoot: z.string().min(1),
  missing: z.boolean(),
  health: z.enum(["ok", "missing", "invalid-manifest", "missing-workflows-dir"]),
  manifest: workflowSourceManifestSchema.nullable(),
  workflowsDir: z.string().min(1),
  createdAt: epochMsSchema,
  updatedAt: epochMsSchema,
}) as unknown as z.ZodType<WorkflowSourceView>;

export interface ProjectWorkflowSourceView {
  bindingId: string;
  projectId: string;
  sourceId: string | null;
  kind: "builtin" | "local-checkout";
  alias: string | null;
  enabled: boolean;
  editMode: "editable" | "read-only";
  isDefault: boolean;
  layoutRevision: number;
  createdAt: number;
  updatedAt: number;
}

export const projectWorkflowSourceViewSchema = strict({
  bindingId: workflowSourceBindingIdSchema,
  projectId: z.string().min(1),
  sourceId: workflowSourceIdSchema.nullable(),
  kind: z.enum(["builtin", "local-checkout"]),
  alias: workflowSourceAliasSchema.nullable(),
  enabled: z.boolean(),
  editMode: z.enum(["editable", "read-only"]),
  isDefault: z.boolean(),
  layoutRevision: z.number().int().nonnegative(),
  createdAt: epochMsSchema,
  updatedAt: epochMsSchema,
}) as unknown as z.ZodType<ProjectWorkflowSourceView>;

export interface WorkflowSourceListResponse {
  items: WorkflowSourceView[];
  nextCursor: string | null;
}

export const workflowSourceListResponseSchema = strict({
  items: z.array(workflowSourceViewSchema),
  nextCursor: z.string().nullable(),
}) as unknown as z.ZodType<WorkflowSourceListResponse>;

export interface ProjectWorkflowSourceListResponse {
  items: ProjectWorkflowSourceView[];
  nextCursor: string | null;
}

export const projectWorkflowSourceListResponseSchema = strict({
  items: z.array(projectWorkflowSourceViewSchema),
  nextCursor: z.string().nullable(),
}) as unknown as z.ZodType<ProjectWorkflowSourceListResponse>;

export interface RegisterWorkflowSourceRequest {
  path: string;
  name?: string;
}

export const registerWorkflowSourceRequestSchema = strict({
  path: z.string().min(1).max(4096),
  name: z.string().trim().min(1).max(200).optional(),
}) as unknown as z.ZodType<RegisterWorkflowSourceRequest>;

export interface RelinkWorkflowSourceRequest {
  path: string;
}

export const relinkWorkflowSourceRequestSchema = strict({
  path: z.string().min(1).max(4096),
}) as unknown as z.ZodType<RelinkWorkflowSourceRequest>;

export interface AttachWorkflowSourceRequest {
  sourceId: string;
  alias: string;
  editMode?: "editable" | "read-only";
  enabled?: boolean;
}

export const attachWorkflowSourceRequestSchema = strict({
  sourceId: workflowSourceIdSchema,
  alias: workflowSourceAliasSchema,
  editMode: z.enum(["editable", "read-only"]).optional(),
  enabled: z.boolean().optional(),
}) as unknown as z.ZodType<AttachWorkflowSourceRequest>;

export interface UpdateWorkflowSourceBindingRequest {
  alias?: string;
  enabled?: boolean;
  editMode?: "editable" | "read-only";
  isDefault?: boolean;
}

export const updateWorkflowSourceBindingRequestSchema = strict({
  alias: workflowSourceAliasSchema.optional(),
  enabled: z.boolean().optional(),
  editMode: z.enum(["editable", "read-only"]).optional(),
  isDefault: z.boolean().optional(),
}) as unknown as z.ZodType<UpdateWorkflowSourceBindingRequest>;
