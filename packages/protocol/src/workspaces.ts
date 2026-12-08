import { z } from "zod";

export const workspacesPath = "/api/v1/workspaces";

const displayName = z
  .string()
  .trim()
  .min(1)
  .regex(/^[^\p{Cc}]+$/u);
export const createWorkspaceSchema = z.object({ name: displayName.max(100) });
export const createFileSchema = z.object({
  name: displayName.max(255).regex(/^(?!\.{1,2}$)[^/\\]+$/u),
});
export const setMemberSchema = z.object({
  login: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .regex(/^[a-z\d_-]+$/i),
  role: z.enum(["editor", "viewer"]),
});

export type WorkspaceRole = "owner" | "editor" | "viewer";
export interface Workspace {
  id: string;
  name: string;
  role: WorkspaceRole;
}
export interface WorkspaceFile {
  id: string;
  name: string;
}
export interface WorkspaceMember {
  login: string;
  role: WorkspaceRole;
}
export interface WorkspaceDetail {
  workspace: Workspace;
  files: WorkspaceFile[];
  members: WorkspaceMember[];
}
