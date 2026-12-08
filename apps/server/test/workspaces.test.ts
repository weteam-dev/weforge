import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { after, before, test, type TestContext } from "node:test";
import { Pool } from "pg";
import {
  workspacesPath,
  type Workspace,
  type WorkspaceDetail,
} from "@weforge/protocol/workspaces";
import { createSession, revokeSession } from "../src/auth/store.ts";
import { CollaborationJournal, migrateJournal } from "../src/collab/journal.ts";
import { createWorkspaceHandler } from "../src/workspaces.ts";

const connectionString = process.env.TEST_DATABASE_URL;
if (!connectionString)
  throw new Error("Set TEST_DATABASE_URL to a test database");
const pool = new Pool({ connectionString, connectionTimeoutMillis: 5_000 });
const origin = "https://weforge.example";
const journal = new CollaborationJournal(pool);
before(() => migrateJournal(pool));
after(() => pool.end());

async function fixture(t: TestContext) {
  const users: number[] = [];
  const workspaceIds: string[] = [];
  const server = createServer(createWorkspaceHandler(pool, origin));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}${workspacesPath}`;
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const table of ["documents", "memberships", "workspaces"]) {
      await pool.query(
        `DELETE FROM weforge_collab.${table} WHERE workspace_id = ANY($1::uuid[])`,
        [workspaceIds],
      );
    }
    await pool.query(
      "DELETE FROM weforge_collab.sessions WHERE user_id IN (SELECT user_id FROM weforge_collab.github_users WHERE github_id = ANY($1::bigint[]))",
      [users],
    );
    await pool.query(
      "DELETE FROM weforge_collab.github_users WHERE github_id = ANY($1::bigint[])",
      [users],
    );
  });
  async function user() {
    const id = randomInt(1, 2 ** 47);
    const login = "member-" + id;
    users.push(id);
    const token = await createSession(pool, { id, login });
    const cookie = "weforge_session=" + token;
    const get = (path = "") => fetch(base + path, { headers: { cookie } });
    function post(path: string, body: object, source = origin) {
      return fetch(base + path, {
        method: "POST",
        headers: { cookie, origin: source, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    }
    return { id, login, token, get, post };
  }
  return { base, user, workspaceIds };
}

test("members can create and open root files according to their current role", async (t) => {
  const f = await fixture(t);
  const owner = await f.user();
  const collaborator = await f.user();
  assert.equal((await fetch(f.base)).status, 401);
  assert.deepEqual(await (await owner.get()).json(), { workspaces: [] });
  assert.equal(
    (await owner.post("", { name: "Other" }, "https://other.example")).status,
    403,
  );
  const created = await owner.post("", { name: "Shared project" });
  assert.equal(created.status, 201);
  const { workspace } = (await created.json()) as { workspace: Workspace };
  f.workspaceIds.push(workspace.id);
  assert.equal(workspace.role, "owner");
  assert.equal(workspace.name, "Shared project");
  const path = "/" + workspace.id;
  const overview = (await (await owner.get(path)).json()) as WorkspaceDetail;
  assert.deepEqual(overview.workspace, workspace);
  assert.deepEqual(overview.members, [{ login: owner.login, role: "owner" }]);
  assert.equal(overview.files.length, 1);
  assert.equal(overview.files[0].name, "README.md");
  assert.equal(
    (
      await journal.recover({
        workspaceId: workspace.id,
        fileId: overview.files[0].id,
      })
    ).revision,
    0n,
  );
  assert.deepEqual(await (await collaborator.get()).json(), { workspaces: [] });
  assert.equal((await collaborator.get(path)).status, 404);
  assert.equal(
    (await collaborator.post(path + "/files", { name: "invisible" })).status,
    404,
  );
  const grant = (login: string, role: string) =>
    owner.post(path + "/members", { login, role });
  assert.equal((await grant("nobody-" + randomUUID(), "editor")).status, 404);
  assert.equal((await grant(collaborator.login, "owner")).status, 400);
  assert.equal((await grant(owner.login, "viewer")).status, 409);
  const member = await grant(collaborator.login.toUpperCase(), "editor");
  assert.equal(member.status, 200);
  assert.deepEqual(await member.json(), {
    member: { login: collaborator.login, role: "editor" },
  });
  assert.deepEqual(await (await collaborator.get()).json(), {
    workspaces: [{ ...workspace, role: "editor" }],
  });
  assert.equal(
    (
      await collaborator.post(path + "/members", {
        login: owner.login,
        role: "viewer",
      })
    ).status,
    403,
  );
  for (const name of [
    "../file",
    "src\\file",
    ".",
    "..",
    "  ",
    "a\u0000b",
    "x".repeat(256),
  ]) {
    assert.equal(
      (await collaborator.post(path + "/files", { name })).status,
      400,
    );
  }
  const create = () =>
    collaborator.post(path + "/files", { name: "notes.txt" });
  const responses = await Promise.all([create(), create()]);
  assert.deepEqual(responses.map((r) => r.status).sort(), [201, 409]);
  const { file } = await responses.find((r) => r.status === 201)!.json();
  assert.equal(
    (await journal.recover({ workspaceId: workspace.id, fileId: file.id }))
      .revision,
    0n,
  );
  assert.equal((await grant(collaborator.login, "viewer")).status, 200);
  assert.equal(
    (await collaborator.post(path + "/files", { name: "blocked.txt" })).status,
    403,
  );
  const readOnly = (await (
    await collaborator.get(path)
  ).json()) as WorkspaceDetail;
  assert.equal(readOnly.workspace.role, "viewer");
  assert.deepEqual(
    readOnly.files.map((f) => f.id).sort(),
    [file.id, overview.files[0].id].sort(),
  );
  assert.ok(
    readOnly.members.some(
      (m) => m.login === collaborator.login && m.role === "viewer",
    ),
  );
  await revokeSession(pool, owner.token);
  assert.equal((await owner.get(path)).status, 401);
  assert.equal(
    (await owner.post(path + "/files", { name: "after-logout" })).status,
    401,
  );
});

test("existing memberships and journal documents keep their IDs and tombstones", async (t) => {
  const f = await fixture(t);
  const owner = await f.user();
  const workspaceId = randomUUID();
  const first = { workspaceId, fileId: randomUUID() };
  const deleted = { workspaceId, fileId: randomUUID() };
  f.workspaceIds.push(workspaceId);
  await pool.query(
    "INSERT INTO weforge_collab.memberships (workspace_id, user_id, role) SELECT $1, user_id, 'owner' FROM weforge_collab.github_users WHERE github_id = $2",
    [workspaceId, owner.id],
  );
  await journal.create(first);
  await journal.create(deleted);
  await journal.tombstone(deleted);
  const path = "/" + workspaceId;
  const detail = await (await owner.get(path)).json();
  assert.deepEqual(detail.workspace, {
    id: workspaceId,
    name: workspaceId,
    role: "owner",
  });
  assert.deepEqual(detail.files, [{ id: first.fileId, name: first.fileId }]);
  assert.equal(
    (await owner.post(path + "/files", { name: first.fileId })).status,
    409,
  );
  assert.equal(
    (await owner.post(path + "/files", { name: deleted.fileId })).status,
    201,
  );
});
