import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";

export function sendJson(
  response: ServerResponse,
  status: number,
  body: object,
) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  response.end(JSON.stringify(body));
}

export function fail(response: ServerResponse, status: number, code: string) {
  sendJson(response, status, { code, requestId: randomUUID() });
}
