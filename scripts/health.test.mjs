import assert from "node:assert/strict";
import test from "node:test";
import {
  apiReadinessSchema,
  healthPaths,
  livenessSchema,
  runnerReadinessSchema,
} from "@weforge/protocol";

const api = `http://127.0.0.1:${process.env.API_PORT ?? 3001}`;
const runner = process.env.RUNNER_URL ?? "http://127.0.0.1:3002";
const databaseExpected = process.env.EXPECT_DATABASE !== "0";
const runnerExpected = process.env.EXPECT_RUNNER !== "0";

function request(base, path, options) {
  return fetch(new URL(path, base), {
    signal: AbortSignal.timeout(5_000),
    ...options,
  });
}

test("API liveness stays up independently of dependencies", async () => {
  const response = await request(api, healthPaths.apiLive);
  assert.equal(response.status, 200);
  livenessSchema.parse(await response.json());
});

test("API readiness reflects both dependency results and signals unavailability", async () => {
  const ready = databaseExpected && runnerExpected;
  const response = await request(api, healthPaths.apiReady);
  assert.equal(response.status, ready ? 200 : 503);
  assert.deepEqual(apiReadinessSchema.parse(await response.json()), {
    status: ready ? "ready" : "unavailable",
    checks: { database: databaseExpected, runner: runnerExpected },
  });
});

test(
  "Go Runner implements the shared health contract",
  { skip: !runnerExpected },
  async () => {
    const [live, ready] = await Promise.all([
      request(runner, healthPaths.live),
      request(runner, healthPaths.ready),
    ]);
    assert.equal(live.status, 200);
    livenessSchema.parse(await live.json());
    assert.equal(ready.status, 200);
    runnerReadinessSchema.parse(await ready.json());
  },
);

test("API distinguishes unknown endpoints from unsupported methods", async () => {
  const [unknown, method] = await Promise.all([
    request(api, "/unknown"),
    request(api, healthPaths.apiReady, { method: "POST" }),
  ]);
  assert.equal(unknown.status, 404);
  assert.deepEqual(await unknown.json(), { code: "NOT_FOUND" });
  assert.equal(method.status, 405);
  assert.equal(method.headers.get("allow"), "GET");
  assert.deepEqual(await method.json(), { code: "METHOD_NOT_ALLOWED" });
});
