import { z } from "./zod.js";

const strict = z.strictObject;

export const changedFileStatusSchema = z.enum([
  "added",
  "modified",
  "deleted",
  "renamed",
  "untracked",
]);

export type ChangedFileStatus = z.infer<typeof changedFileStatusSchema>;

export const diffLineKindSchema = z.enum(["context", "add", "del", "meta"]);

export type DiffLineKind = z.infer<typeof diffLineKindSchema>;

export interface DiffLine {
  kind: DiffLineKind;
  oldLine: number | null;
  newLine: number | null;
  text: string;
}

export const diffLineSchema = strict({
  kind: diffLineKindSchema,
  oldLine: z.number().int().positive().nullable(),
  newLine: z.number().int().positive().nullable(),
  text: z.string(),
}) as unknown as z.ZodType<DiffLine>;

export interface DiffHunk {
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: DiffLine[];
}

export const diffHunkSchema = strict({
  header: z.string(),
  oldStart: z.number().int().nonnegative(),
  oldLines: z.number().int().nonnegative(),
  newStart: z.number().int().nonnegative(),
  newLines: z.number().int().nonnegative(),
  lines: z.array(diffLineSchema),
}) as unknown as z.ZodType<DiffHunk>;

export interface ChangedFileEntry {
  path: string;
  oldPath?: string;
  status: ChangedFileStatus;
  insertions: number;
  deletions: number;
  binary: boolean;
  truncated: boolean;
  hunks: DiffHunk[];
}

export const changedFileEntrySchema = strict({
  path: z.string().min(1),
  oldPath: z.string().min(1).optional(),
  status: changedFileStatusSchema,
  insertions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  binary: z.boolean(),
  truncated: z.boolean(),
  hunks: z.array(diffHunkSchema),
}) as unknown as z.ZodType<ChangedFileEntry>;

export interface RunChangesStats {
  filesChanged: number;
  insertions: number;
  deletions: number;
  truncatedFiles: number;
}

export const runChangesStatsSchema = strict({
  filesChanged: z.number().int().nonnegative(),
  insertions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  truncatedFiles: z.number().int().nonnegative(),
}) as unknown as z.ZodType<RunChangesStats>;

export interface RunChangesResponse {
  available: boolean;
  reason?: string;
  workspacePath?: string;
  branch?: string | null;
  baseCommit?: string | null;
  headCommit?: string | null;
  stats: RunChangesStats;
  files: ChangedFileEntry[];
}

export const runChangesResponseSchema = strict({
  available: z.boolean(),
  reason: z.string().optional(),
  workspacePath: z.string().optional(),
  branch: z.string().nullable().optional(),
  baseCommit: z.string().nullable().optional(),
  headCommit: z.string().nullable().optional(),
  stats: runChangesStatsSchema,
  files: z.array(changedFileEntrySchema),
}) as unknown as z.ZodType<RunChangesResponse>;
