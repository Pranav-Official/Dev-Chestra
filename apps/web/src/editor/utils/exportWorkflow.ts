import { serializeWorkflow, type WorkflowFile } from "@devchestra/schema";

/** Format a workflow file as indented JSON suitable for export and version control. */
export function formatWorkflowJson(workflow: WorkflowFile): string {
  const serialized = serializeWorkflow(workflow);
  if (serialized.ok) return serialized.value;
  return `${JSON.stringify(workflow, null, 2)}\n`;
}

/** Trigger a browser download for `<workflow.id>.json`. */
export function downloadWorkflowJson(workflow: WorkflowFile): void {
  const text = formatWorkflowJson(workflow);
  const safeId = workflow.id.replace(/[^a-z0-9-_]/giu, "-") || "workflow";
  const blob = new Blob([text], { type: "application/json;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `${safeId}.json`;
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

/** Derive a schema-valid workflow id slug (`^[a-z0-9-]{1,64}$`) from a human name. */
export function slugifyWorkflowId(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 64)
    .replace(/-+$/u, "");
  return slug === "" ? "workflow" : slug;
}

/** Allocate a non-colliding copy id like `<id>-copy`, `<id>-copy-2`, etc. */
export function nextDuplicateWorkflowId(
  sourceId: string,
  existingIds: ReadonlySet<string>,
): string {
  const base = `${sourceId.slice(0, 56)}-copy`;
  if (!existingIds.has(base)) return base;
  for (let i = 2; i < 1000; i += 1) {
    const suffix = `-${i}`;
    const candidate = `${base.slice(0, 64 - suffix.length)}${suffix}`;
    if (!existingIds.has(candidate)) return candidate;
  }
  return `${sourceId.slice(0, 48)}-${Date.now().toString(36)}`;
}
