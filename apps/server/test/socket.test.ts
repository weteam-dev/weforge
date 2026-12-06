import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once, on } from "node:events";
import { createServer } from "node:net";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  collaborationEventSchema,
  collaborationPath,
  type ClientUpdate,
} from "@weforge/protocol/collab";
import { Pool } from "pg";
import WebSocket from "ws";
import * as Y from "yjs";
import { CollaborationJournal, migrateJournal } from "../src/collab/journal.ts";

const connectionString = process.env.TEST_DATABASE_URL;
if (!connectionString)
  throw new Error("Set TEST_DATABASE_URL to a test database");

async function startApi(t: TestContext) {
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const address = probe.address();
  assert.ok(address && typeof address === "object");
  await new Promise<void>((resolve) => probe.close(() => resolve()));

  const origin = `http://127.0.0.1:${address.port}`;
  const api = spawn(
    process.execPath,
    [fileURLToPath(new URL("../src/index.ts", import.meta.url))],
    {
      env: {
        ...process.env,
        DATABASE_URL: connectionString,
        API_PORT: String(address.port),
        GITHUB_CLIENT_ID: "",
        GITHUB_CLIENT_SECRET: "",
      },
      stdio: ["ignore", "ignore", "pipe"],
    },
  );
  let errorLog = "";
  api.stderr.on("data", (data) => {
    errorLog += data;
  });
  const exited = once(api, "exit");
  async function stop() {
    api.kill("SIGKILL");
    await exited;
  }
  t.after(stop);
  for (let attempt = 0; attempt < 100; attempt++) {
    if (api.exitCode !== null || api.signalCode !== null) break;
    const health = await fetch(origin + "/api/healthz", {
      signal: AbortSignal.timeout(750),
    }).catch(() => undefined);
    if (health) {
      await health.body?.cancel();
      if (health.ok) return { origin, stop };
    }
    await delay(100);
  }
  throw new Error("API did not become live. " + errorLog);
}

test("the API serves health when GitHub login is disabled", async (t) => {
  const { origin } = await startApi(t);
  const session = await fetch(origin + "/api/v1/auth/session");
  assert.equal(session.status, 503);
  assert.equal((await session.json()).code, "UNAVAILABLE");
  const health = await fetch(origin + "/api/healthz");
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: "ok" });
});

test(
  "two clients recover acknowledged edits after a disconnect and API restart, and respect role changes",
  { timeout: 45000 },
  async (t) => {
    const workspaceId = randomUUID();
    const fileId = randomUUID();
    const pool = new Pool({ connectionString, connectionTimeoutMillis: 5000 });
    const alice = {
      userId: randomUUID(),
      token: randomBytes(32).toString("hex"),
    };
    const bob = {
      userId: randomUUID(),
      token: randomBytes(32).toString("hex"),
    };
    t.after(async () => {
      try {
        for (const table of [
          "receipts",
          "updates",
          "documents",
          "memberships",
        ]) {
          await pool.query(
            `DELETE FROM weforge_collab.${table} WHERE workspace_id = $1`,
            [workspaceId],
          );
        }
        await pool.query(
          "DELETE FROM weforge_collab.sessions WHERE user_id = ANY($1::uuid[])",
          [[alice.userId, bob.userId]],
        );
      } finally {
        await pool.end();
      }
    });
    await migrateJournal(pool);
    await new CollaborationJournal(pool).create({ workspaceId, fileId });
    for (const { userId, token } of [alice, bob]) {
      await pool.query(
        "INSERT INTO weforge_collab.sessions(token_hash, user_id, expires_at) VALUES ($1, $2, now() + interval '10 minutes')",
        [createHash("sha256").update(token).digest(), userId],
      );
      await pool.query(
        "INSERT INTO weforge_collab.memberships(workspace_id, user_id, role) VALUES ($1, $2, 'editor')",
        [workspaceId, userId],
      );
    }
    function connect(origin: string, token: string) {
      const socket = new WebSocket(
        origin.replace("http:", "ws:") + collaborationPath(workspaceId, fileId),
        {
          origin,
          headers: { Cookie: `weforge_session=${token}` },
        },
      );
      t.after(() => socket.terminate());
      const messages = on(socket, "message", {
        close: ["close"],
        signal: t.signal,
      });
      async function next() {
        const { value, done } = await messages.next();
        assert.ok(!done, "connection closed before the expected message");
        return collaborationEventSchema.parse(JSON.parse(value[0].toString()));
      }
      return {
        socket,
        next,
        send: (update: ClientUpdate) => socket.send(JSON.stringify(update)),
      };
    }
    function edit(doc: Y.Doc, text: string): ClientUpdate {
      const state = Y.encodeStateVector(doc);
      const content = doc.getText("content");
      content.insert(content.length, text);
      const update = Buffer.from(Y.encodeStateAsUpdate(doc, state)).toString(
        "base64",
      );
      return { version: 1, type: "update", updateId: randomUUID(), update };
    }
    const aliceDoc = new Y.Doc();
    const bobDoc = new Y.Doc();
    async function restore(
      client: ReturnType<typeof connect>,
      doc: Y.Doc,
      revision: string,
    ) {
      const snapshot = await client.next();
      assert.ok(snapshot.type === "snapshot");
      assert.equal(snapshot.fileId, fileId);
      assert.equal(snapshot.revision, revision);
      Y.applyUpdate(doc, Buffer.from(snapshot.update, "base64"));
    }
    async function ack(
      client: ReturnType<typeof connect>,
      updateId: string,
      revision: string,
    ) {
      assert.deepEqual(await client.next(), {
        version: 1,
        type: "durabilityAck",
        fileId,
        updateId,
        revision,
      });
    }
    let api = await startApi(t);
    let a = connect(api.origin, alice.token);
    let b = connect(api.origin, bob.token);
    await Promise.all([restore(a, aliceDoc, "0"), restore(b, bobDoc, "0")]);
    const first = edit(aliceDoc, "one");
    a.send(first);
    const broadcast = await b.next();
    assert.deepEqual(broadcast, { ...first, fileId, revision: "1" });
    Y.applyUpdate(bobDoc, Buffer.from(first.update, "base64"));
    await ack(a, first.updateId, "1");
    const disconnected = once(b.socket, "close");
    b.socket.terminate();
    await disconnected;

    const pending = edit(bobDoc, " offline");
    const online = edit(aliceDoc, " online");
    a.send(online);
    await ack(a, online.updateId, "2");
    b = connect(api.origin, bob.token);
    await restore(b, bobDoc, "2");
    b.send(pending);
    assert.deepEqual(await a.next(), { ...pending, fileId, revision: "3" });
    Y.applyUpdate(aliceDoc, Buffer.from(pending.update, "base64"));
    await ack(b, pending.updateId, "3");
    const expected = aliceDoc.getText("content").toString();
    assert.equal(bobDoc.getText("content").toString(), expected);

    await api.stop();
    api = await startApi(t);
    a = connect(api.origin, alice.token);
    const restored = new Y.Doc();
    await restore(a, restored, "3");
    assert.equal(restored.getText("content").toString(), expected);
    a.send(first);
    await ack(a, first.updateId, "1");

    await pool.query(
      "UPDATE weforge_collab.memberships SET role = 'viewer' WHERE workspace_id = $1 AND user_id = $2",
      [workspaceId, bob.userId],
    );
    b = connect(api.origin, bob.token);
    await restore(b, new Y.Doc(), "3");
    b.send(edit(new Y.Doc(), "denied"));
    const denial = await b.next();
    assert.ok(denial.type === "error");
    assert.equal(denial.code, "FORBIDDEN");
    assert.equal(
      (await new CollaborationJournal(pool).recover({ workspaceId, fileId }))
        .revision,
      3n,
    );
    await pool.query(
      "DELETE FROM weforge_collab.memberships WHERE workspace_id = $1 AND user_id = $2",
      [workspaceId, alice.userId],
    );
    const revoked = once(a.socket, "close");
    a.send(edit(restored, "revoked"));
    const [closeCode] = await revoked;
    assert.equal(closeCode, 1008);
    assert.equal(
      (await new CollaborationJournal(pool).recover({ workspaceId, fileId }))
        .revision,
      3n,
    );
  },
);
