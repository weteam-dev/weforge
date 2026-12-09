import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";

export const loginTtlSeconds = 600;
export const sessionTtlSeconds = 8 * 60 * 60;

function randomToken() {
  return randomBytes(32).toString("hex");
}

function validToken(token: string | null): token is string {
  return token !== null && /^[a-f0-9]{64}$/.test(token);
}

export function tokenHash(token: string): Buffer {
  return createHash("sha256").update(token).digest();
}

export function readCookie(
  header: string | undefined,
  name: string,
): string | null {
  const prefix = name + "=";
  const matches = (header ?? "")
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.startsWith(prefix));
  return matches.length === 1 ? matches[0].slice(prefix.length) : null;
}

export function sessionToken(header: string | undefined): string | null {
  const value = readCookie(header, "weforge_session");
  return validToken(value) ? value : null;
}

export async function createLoginAttempt(pool: Pool) {
  const state = randomToken();
  const browserToken = randomToken();
  const verifier = randomToken();
  await pool.query(
    `WITH expired AS (
       SELECT state_hash FROM weforge_collab.oauth_attempts
       WHERE expires_at <= statement_timestamp() ORDER BY expires_at LIMIT 32 FOR UPDATE SKIP LOCKED
     ), pruned AS (
       DELETE FROM weforge_collab.oauth_attempts WHERE state_hash IN (SELECT state_hash FROM expired)
     )
     INSERT INTO weforge_collab.oauth_attempts (state_hash, browser_hash, verifier, expires_at)
     VALUES ($1, $2, $3, statement_timestamp() + make_interval(secs => $4))`,
    [tokenHash(state), tokenHash(browserToken), verifier, loginTtlSeconds],
  );
  return { state, browserToken, verifier };
}

export async function consumeLoginAttempt(
  pool: Pool,
  state: string,
  browserToken: string,
): Promise<string | null> {
  if (!validToken(state) || !validToken(browserToken)) return null;
  const result = await pool.query<{ verifier: string }>(
    `DELETE FROM weforge_collab.oauth_attempts
     WHERE state_hash = $1 AND browser_hash = $2 AND expires_at > clock_timestamp()
     RETURNING verifier`,
    [tokenHash(state), tokenHash(browserToken)],
  );
  return result.rows[0]?.verifier ?? null;
}

export async function createSession(
  pool: Pool,
  user: { id: number; login: string },
  previousToken: string | null = null,
): Promise<string> {
  const token = randomToken();
  // Identity assignment, session rotation and issuing the new session commit together.
  await pool.query(
    `WITH identity AS (
       INSERT INTO weforge_collab.github_users (user_id, github_id, login)
       VALUES ($1, $2, $3)
       ON CONFLICT (github_id) DO UPDATE SET login = EXCLUDED.login
       RETURNING user_id
     ), expired AS (
       SELECT token_hash FROM weforge_collab.sessions
       WHERE expires_at <= statement_timestamp() ORDER BY expires_at LIMIT 32 FOR UPDATE SKIP LOCKED
     ), revoked AS (
       DELETE FROM weforge_collab.sessions WHERE token_hash = $4 OR token_hash IN (SELECT token_hash FROM expired)
     )
     INSERT INTO weforge_collab.sessions (token_hash, user_id, expires_at)
     SELECT $5, user_id, statement_timestamp() + make_interval(secs => $6) FROM identity`,
    [
      randomUUID(),
      user.id,
      user.login,
      validToken(previousToken) ? tokenHash(previousToken) : null,
      tokenHash(token),
      sessionTtlSeconds,
    ],
  );
  return token;
}

export async function sessionIdentity(
  pool: Pool | PoolClient,
  token: string | null,
  lock = false,
): Promise<{ id: string; login: string } | null> {
  if (!validToken(token)) return null;
  const result = await pool.query<{ id: string; login: string }>(
    `SELECT u.user_id AS id, u.login FROM weforge_collab.sessions s
     JOIN weforge_collab.github_users u ON u.user_id = s.user_id
     WHERE s.token_hash = $1 AND s.expires_at > clock_timestamp()
     ${lock ? "FOR SHARE OF s" : ""}`,
    [tokenHash(token)],
  );
  return result.rows[0] ?? null;
}

export async function revokeSession(
  pool: Pool,
  token: string | null,
): Promise<void> {
  if (!validToken(token)) return;
  await pool.query(
    "DELETE FROM weforge_collab.sessions WHERE token_hash = $1",
    [tokenHash(token)],
  );
}
