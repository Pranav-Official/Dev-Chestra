/** Target product identity shared by source resolution and workflow authoring. */
export interface WorkflowProject {
  id: string;
  path: string;
  kind: "git" | "folder";
  missing: boolean;
}
