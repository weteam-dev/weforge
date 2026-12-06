import { createServer, type ServerResponse } from "node:http";
import pg from "pg";
import { createAuthHandler, readAuthConfig } from "./auth/http.ts";
import { migrateJournal } from "./collab/journal.ts";
import { attachCollaboration } from "./collab/socket.ts";
import { workspaceAccess } from "./collab/access.ts";
import {
  healthPaths,
  runnerReadinessSchema,
  type ApiReadiness,
} from "@weforge/protocol";

const timeoutMs = 1_500;
const port = Number(process.env.API_PORT ?? "3001");
const runnerReadyUrl = new URL(
  healthPaths.ready,
  process.env.RUNNER_URL ?? "http://127.0.0.1:3002",
);

if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  throw new Error("API_PORT must be a valid TCP port");
}
if (!["http:", "https:"].includes(runnerReadyUrl.protocol)) {
  throw new Error("RUNNER_URL must use HTTP or HTTPS");
}

const database = process.env.DATABASE_URL
  ? new pg.Pool({
      connectionString: process.env.DATABASE_URL,
      connectionTimeoutMillis: timeoutMs,
      query_timeout: timeoutMs,
      statement_timeout: timeoutMs,
      max: 4,
    })
  : undefined;

// A dropped idle connection must not take down the process.
database?.on("error", () =>
  console.error("An idle database connection closed"),
);

// Share initialization between concurrent readiness checks and connections.
// A failed migration can be retried when PostgreSQL becomes available again.
let schemaReady: Promise<void> | undefined;
function ensureSchema(pool: pg.Pool) {
  return (schemaReady ??= migrateJournal(pool).catch((error) => {
    schemaReady = undefined;
    throw error;
  }));
}

function send(response: ServerResponse, code: number, body: object) {
  response.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  response.end(JSON.stringify(body));
}

async function databaseReady() {
  if (!database) return false;
  try {
    await ensureSchema(database);
    await database.query("SELECT 1");
    return true;
  } catch {
    return false;
  }
}

async function runnerReady() {
  try {
    const response = await fetch(runnerReadyUrl, {
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "error",
    });
    if (!response.ok) {
      await response.body?.cancel();
      return false;
    }
    return runnerReadinessSchema.safeParse(await response.json()).success;
  } catch {
    return false;
  }
}

async function readiness(): Promise<ApiReadiness> {
  const [database, runner] = await Promise.all([
    databaseReady(),
    runnerReady(),
  ]);
  return {
    status: database && runner ? "ready" : "unavailable",
    checks: { database, runner },
  };
}

const handleAuth = createAuthHandler(
  database,
  readAuthConfig(),
  fetch,
  ensureSchema,
);

const server = createServer(async (request, response) => {
  const path = request.url?.split("?", 1)[0];
  if (path?.startsWith("/api/v1/auth/")) {
    await handleAuth(request, response);
    return;
  }
  if (path !== healthPaths.apiLive && path !== healthPaths.apiReady) {
    send(response, 404, { code: "NOT_FOUND" });
    return;
  }
  if (request.method !== "GET") {
    response.setHeader("Allow", "GET");
    send(response, 405, { code: "METHOD_NOT_ALLOWED" });
    return;
  }
  if (path === healthPaths.apiLive) {
    send(response, 200, { status: "ok" });
    return;
  }

  const result = await readiness();
  send(response, result.status === "ready" ? 200 : 503, result);
});

function collaboration(pool: pg.Pool) {
  const authorize = workspaceAccess(pool);
  return attachCollaboration(server, pool, async (request, key, client) => {
    await ensureSchema(pool);
    return authorize(request, key, client);
  });
}
const closeCollaboration = database && collaboration(database);

server.listen(port, "127.0.0.1", () => {
  console.info(`API listening at http://127.0.0.1:${port}`);
});

function shutdown() {
  closeCollaboration?.();
  server.close(() => {
    void database?.end();
  });
}

process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
