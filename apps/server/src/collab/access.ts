import type { Pool } from "pg";
import { sessionToken, tokenHash } from "../auth/store.ts";
import type { CollaborationAuthorizer } from "./socket.ts";

export function workspaceAccess(pool: Pool): CollaborationAuthorizer {
  return async (request, key, client) => {
    const token = sessionToken(request.headers.cookie);
    if (!token) return null;

    // Hold both rows for the duration of a write, including idempotent replays.
    const result = await (client ?? pool).query<{
      role: "owner" | "editor" | "viewer";
    }>(
      `SELECT m.role FROM weforge_collab.sessions s
       JOIN weforge_collab.memberships m ON m.user_id = s.user_id
       WHERE s.token_hash = $1 AND s.expires_at > clock_timestamp()
         AND m.workspace_id = $2
       ${client ? "FOR SHARE OF s, m" : ""}`,
      [tokenHash(token), key.workspaceId],
    );
    return result.rows[0]?.role ?? null;
  };
}
