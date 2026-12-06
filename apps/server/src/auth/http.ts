import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Pool } from "pg";
import { authorizationUrl, githubMember, type AuthConfig } from "./github.ts";
import {
  createLoginAttempt,
  consumeLoginAttempt,
  createSession,
  loginTtlSeconds,
  readCookie,
  revokeSession,
  sessionToken,
  sessionTtlSeconds,
  sessionUser,
} from "./store.ts";
export { readAuthConfig, type AuthConfig } from "./github.ts";

const prefix = "/api/v1/auth/";
const bindingName = "weforge_oauth";
const sessionName = "weforge_session";
const routes = new Map([
  [prefix + "github", "GET"],
  [prefix + "github/callback", "GET"],
  [prefix + "session", "GET"],
  [prefix + "logout", "POST"],
]);

function cookie(
  name: string,
  value: string,
  maxAge: number,
  config: AuthConfig,
) {
  const path = name === bindingName ? prefix + "github/callback" : "/";
  return `${name}=${value}; Path=${path}; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${config.origin.startsWith("https:") ? "; Secure" : ""}`;
}

function json(response: ServerResponse, status: number, value: object) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
  });
  response.end(JSON.stringify(value));
}

function fail(response: ServerResponse, status: number, code: string) {
  json(response, status, { code, requestId: randomUUID() });
}

export function createAuthHandler(
  pool: Pool | undefined,
  config: AuthConfig | null,
  fetchImpl: typeof fetch = fetch,
  ensureReady?: (pool: Pool) => Promise<void>,
) {
  return async (
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> => {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Referrer-Policy", "no-referrer");
    const [path, query = ""] = (request.url ?? "/").split("?", 2);
    const method = routes.get(path);
    if (!method) return fail(response, 404, "NOT_FOUND");
    if (request.method !== method) {
      response.setHeader("Allow", method);
      return fail(response, 405, "METHOD_NOT_ALLOWED");
    }
    const previous = sessionToken(request.headers.cookie);
    try {
      if (!pool || !config) return fail(response, 503, "UNAVAILABLE");
      if (
        path === prefix + "logout" &&
        request.headers.origin !== config.origin
      )
        return fail(response, 403, "FORBIDDEN");
      await ensureReady?.(pool);
      if (path === prefix + "session") {
        const user = await sessionUser(pool, previous);
        return json(response, 200, { user });
      }
      if (path === prefix + "logout") {
        await revokeSession(pool, previous);
        response.setHeader("Set-Cookie", cookie(sessionName, "", 0, config));
        response.writeHead(204);
        response.end();
        return;
      }
      if (path === prefix + "github") {
        const { state, browserToken, verifier } =
          await createLoginAttempt(pool);
        response.setHeader(
          "Set-Cookie",
          cookie(bindingName, browserToken, loginTtlSeconds, config),
        );
        response.writeHead(302, {
          Location: authorizationUrl(config, state, verifier),
        });
        response.end();
        return;
      }
      const params = new URLSearchParams(query);
      const states = params.getAll("state");
      const binding = readCookie(request.headers.cookie, bindingName);
      if (!binding || states.length !== 1)
        return fail(response, 400, "INVALID_STATE");
      const verifier = await consumeLoginAttempt(pool, states[0], binding);
      if (!verifier) return fail(response, 400, "INVALID_STATE");
      const clearBinding = cookie(bindingName, "", 0, config);
      response.setHeader("Set-Cookie", clearBinding);
      if (params.has("error")) return fail(response, 403, "FORBIDDEN");
      const codes = params.getAll("code");
      if (codes.length !== 1 || !codes[0] || codes[0].length > 1024)
        return fail(response, 400, "INVALID_STATE");
      const user = await githubMember(config, codes[0], verifier, fetchImpl);
      if (!user) return fail(response, 403, "FORBIDDEN");
      const token = await createSession(pool, user, previous);
      response.setHeader("Set-Cookie", [
        clearBinding,
        cookie(sessionName, token, sessionTtlSeconds, config),
      ]);
      response.writeHead(302, { Location: config.origin + "/" });
      response.end();
    } catch {
      fail(response, 503, "UNAVAILABLE");
    }
  };
}
