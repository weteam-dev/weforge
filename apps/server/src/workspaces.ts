import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Pool, PoolClient } from "pg";
import {
  createFileSchema,
  createWorkspaceSchema,
  setMemberSchema,
  workspacesPath,
  type Workspace,
  type WorkspaceDetail,
  type WorkspaceFile,
  type WorkspaceMember,
} from "@weforge/protocol/workspaces";
import { sessionIdentity, sessionToken } from "./auth/store.ts";
import { transaction } from "./database.ts";
import { fail, sendJson } from "./http.ts";

const uuid =
  "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
const pathPattern = new RegExp(
  `^${workspacesPath}(?:/(${uuid})(?:/(files|members))?)?$`,
);
const maxBodyBytes = 4096;

class RequestError extends Error {
  readonly status: number;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
  }
}

async function readBody(request: IncomingMessage): Promise<unknown> {
  if (
    request.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase() !==
    "application/json"
  )
    throw new RequestError(415, "INVALID_STATE");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBodyBytes) {
      request.resume();
      throw new RequestError(413, "RESOURCE_EXHAUSTED");
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new RequestError(400, "INVALID_STATE");
  }
}

// Early collaboration deployments created memberships and documents without
// display names. Their immutable IDs remain a usable label in the explorer.
const selectWorkspace = `
  SELECT m.workspace_id AS id, COALESCE(w.name, m.workspace_id::text) AS name, m.role
  FROM weforge_collab.memberships m
  LEFT JOIN weforge_collab.workspaces w ON w.workspace_id = m.workspace_id
  WHERE m.user_id = $1`;

async function createFile(
  client: PoolClient,
  workspaceId: string,
  name: string,
) {
  const { rows } = await client.query<WorkspaceFile>(
    `INSERT INTO weforge_collab.documents (workspace_id, file_id, name)
     VALUES ($1, $2, $3)
     ON CONFLICT DO NOTHING RETURNING file_id AS id, name`,
    [workspaceId, randomUUID(), name],
  );
  if (!rows.length) throw new RequestError(409, "CONFLICT");
  return rows[0];
}

async function createWorkspace(
  client: PoolClient,
  userId: string,
  body: unknown,
) {
  const parsed = createWorkspaceSchema.safeParse(body);
  if (!parsed.success) throw new RequestError(400, "INVALID_STATE");
  const workspace: Workspace = {
    id: randomUUID(),
    name: parsed.data.name,
    role: "owner",
  };
  await client.query(
    "INSERT INTO weforge_collab.workspaces (workspace_id, name) VALUES ($1, $2)",
    [workspace.id, workspace.name],
  );
  await client.query(
    "INSERT INTO weforge_collab.memberships (workspace_id, user_id, role) VALUES ($1, $2, 'owner')",
    [workspace.id, userId],
  );
  await createFile(client, workspace.id, "README.md");
  return { workspace };
}

async function detail(
  client: PoolClient,
  workspace: Workspace,
): Promise<WorkspaceDetail> {
  const files = await client.query<WorkspaceFile>(
    `SELECT file_id AS id, COALESCE(name, file_id::text) AS name
     FROM weforge_collab.documents WHERE workspace_id = $1 AND NOT deleted
     ORDER BY name, file_id`,
    [workspace.id],
  );
  const members = await client.query<WorkspaceMember>(
    `SELECT u.login, m.role FROM weforge_collab.memberships m
     JOIN weforge_collab.github_users u USING (user_id) WHERE m.workspace_id = $1
     ORDER BY (m.role = 'owner') DESC, lower(u.login), u.user_id`,
    [workspace.id],
  );
  return { workspace, files: files.rows, members: members.rows };
}

async function setMember(
  client: PoolClient,
  workspaceId: string,
  body: unknown,
) {
  const parsed = setMemberSchema.safeParse(body);
  if (!parsed.success) throw new RequestError(400, "INVALID_STATE");
  const { login, role } = parsed.data;
  const { rows } = await client.query<{ user_id: string; login: string }>(
    "SELECT user_id, login FROM weforge_collab.github_users WHERE lower(login) = lower($1) LIMIT 2 FOR SHARE",
    [login],
  );
  if (!rows.length) throw new RequestError(404, "NOT_FOUND");
  // Distinct GitHub IDs can have the same last-seen login after a rename.
  if (rows.length !== 1) throw new RequestError(409, "CONFLICT");
  const updated = await client.query(
    `INSERT INTO weforge_collab.memberships AS m (workspace_id, user_id, role)
     VALUES ($1, $2, $3)
     ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = EXCLUDED.role
     WHERE m.role <> 'owner'`,
    [workspaceId, rows[0].user_id, role],
  );
  if (!updated.rowCount) throw new RequestError(409, "CONFLICT");
  return { member: { login: rows[0].login, role } };
}

export function createWorkspaceHandler(
  pool: Pool | undefined,
  origin: string | undefined,
  ensureReady?: (pool: Pool) => Promise<void>,
) {
  return async (
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> => {
    const route = pathPattern.exec((request.url ?? "").split("?", 1)[0]);
    if (!route) return fail(response, 404, "NOT_FOUND");
    const [, workspaceId, resource] = route;
    const write = request.method === "POST";
    const methods = resource
      ? ["POST"]
      : workspaceId
        ? ["GET"]
        : ["GET", "POST"];
    if (!methods.includes(request.method ?? "")) {
      response.setHeader("Allow", methods.join(", "));
      return fail(response, 405, "METHOD_NOT_ALLOWED");
    }
    if (!pool || !origin) return fail(response, 503, "UNAVAILABLE");
    if (write && request.headers.origin !== origin)
      return fail(response, 403, "FORBIDDEN");
    const token = sessionToken(request.headers.cookie);
    if (!token) return fail(response, 401, "FORBIDDEN");
    try {
      const body = write ? await readBody(request) : undefined;
      await ensureReady?.(pool);
      const result = await transaction(
        pool,
        write ? "write" : "snapshot",
        async (client) => {
          const user = await sessionIdentity(client, token, write);
          if (!user) throw new RequestError(401, "FORBIDDEN");
          if (!workspaceId) {
            if (write) return createWorkspace(client, user.id, body);
            const list = await client.query<Workspace>(
              selectWorkspace + " ORDER BY name, id",
              [user.id],
            );
            return { workspaces: list.rows };
          }
          const { rows } = await client.query<Workspace>(
            selectWorkspace +
              " AND m.workspace_id = $2" +
              (write ? " FOR SHARE OF m" : ""),
            [user.id, workspaceId],
          );
          const workspace = rows[0];
          if (!workspace) throw new RequestError(404, "NOT_FOUND");
          if (!resource) return detail(client, workspace);
          if (resource === "members") {
            if (workspace.role !== "owner")
              throw new RequestError(403, "FORBIDDEN");
            return setMember(client, workspaceId, body);
          }
          if (workspace.role === "viewer")
            throw new RequestError(403, "FORBIDDEN");
          const parsed = createFileSchema.safeParse(body);
          if (!parsed.success) throw new RequestError(400, "INVALID_STATE");
          return {
            file: await createFile(client, workspaceId, parsed.data.name),
          };
        },
      );
      sendJson(response, write && resource !== "members" ? 201 : 200, result);
    } catch (error) {
      if (error instanceof RequestError)
        return fail(response, error.status, error.message);
      fail(response, 503, "UNAVAILABLE");
    }
  };
}
