import { z } from "zod";

export function collaborationPath(workspaceId: string, fileId: string): string {
  return `/api/v1/workspaces/${workspaceId}/files/${fileId}/collab`;
}

const version = z.literal(1);
const revision = z.string().regex(/^(0|[1-9][0-9]*)$/);
const fileId = z.uuid();
const updateId = z.uuid();
const update = z.base64().min(1);

export const clientUpdateSchema = z.object({
  version,
  type: z.literal("update"),
  updateId,
  update,
});

const delivery = { version, fileId, revision };
const errorCode = z.enum([
  "FORBIDDEN",
  "NOT_FOUND",
  "CONFLICT",
  "INVALID_STATE",
  "RESOURCE_EXHAUSTED",
  "UNAVAILABLE",
]);

export const collaborationEventSchema = z.discriminatedUnion("type", [
  z.object({ ...delivery, type: z.literal("snapshot"), update }),
  z.object({ ...delivery, type: z.literal("durabilityAck"), updateId }),
  z.object({ ...delivery, type: z.literal("update"), updateId, update }),
  z.object({
    version,
    type: z.literal("error"),
    code: errorCode,
    requestId: z.uuid(),
    updateId: updateId.optional(),
  }),
]);

export type ClientUpdate = z.infer<typeof clientUpdateSchema>;
export type CollaborationEvent = z.infer<typeof collaborationEventSchema>;
export type CollaborationErrorCode = z.infer<typeof errorCode>;
