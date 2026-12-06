import { createHash } from "node:crypto";
import type { Pool } from "pg";
import type { CollaborationAuthorizer } from "./socket.ts";

export function workspaceAccess(pool: Pool): CollaborationAuthorizer {
  return async (request, key, client) => {
    const cookies = (request.headers.cookie ?? "")
      .split(";")
      .map((part) => part.trim());
    const tokens = cookies.filter((part) =>
      part.startsWith("weforge_session="),
    );
    if (tokens.length !== 1) return null;
    const token = tokens[0].slice("weforge_session=".length);
    if (!/^[a-f0-9]{64}$/.test(token)) return null;

    // Hold both rows for the duration of a write, including idempotent replays.
    const result = await (client ?? pool).query<{
      role: "owner" | "editor" | "viewer";
    }>(
      `SELECT m.role FROM weforge_collab.sessions s
       JOIN weforge_collab.memberships m ON m.user_id = s.user_id
       WHERE s.token_hash = $1 AND s.expires_at > clock_timestamp()
         AND m.workspace_id = $2
       ${client ? "FOR SHARE OF s, m" : ""}`,
      [createHash("sha256").update(token).digest(), key.workspaceId],
    );
    return result.rows[0]?.role ?? null;
  };
}
