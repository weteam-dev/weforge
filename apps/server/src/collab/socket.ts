import { randomUUID } from "node:crypto";
import { STATUS_CODES, type IncomingMessage, type Server } from "node:http";
import type { Duplex } from "node:stream";
import type { Pool, PoolClient } from "pg";
import { WebSocket, WebSocketServer } from "ws";
import {
  clientUpdateSchema,
  type CollaborationErrorCode,
  type CollaborationEvent,
} from "@weforge/protocol/collab";
import {
  CollaborationJournal,
  JournalError,
  maxUpdateBytes,
  type DocumentKey,
} from "./journal.ts";

type Role = "viewer" | "editor" | "owner";
export type CollaborationAuthorizer = (
  request: IncomingMessage,
  key: DocumentKey,
  client?: PoolClient,
) => Role | null | Promise<Role | null>;

const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const path = new RegExp(
  `^/api/v1/workspaces/(${uuid})/files/(${uuid})/collab$`,
  "i",
);
const maxFrameBytes = Math.ceil(maxUpdateBytes / 3) * 4 + 512;
const maxQueuedBytes = 8 * 1024 * 1024;
const maxConnections = 256;

interface Peer {
  socket: WebSocket;
  request: IncomingMessage;
  ready: boolean;
}

interface Room {
  peers: Set<Peer>;
  tail: Promise<void>;
  pending: number;
  queuedBytes: number;
}

function send(socket: WebSocket, event: CollaborationEvent) {
  if (socket.readyState !== WebSocket.OPEN) return;
  const payload = JSON.stringify(event);
  // A fresh connection can receive one full snapshot even when the document
  // is larger than the high-water mark for queued outgoing traffic.
  if (
    socket.bufferedAmount > 0 &&
    socket.bufferedAmount + Buffer.byteLength(payload) > maxQueuedBytes
  ) {
    socket.close(1009, "Collaboration buffer exceeded");
    return;
  }
  socket.send(payload);
}

function sendError(
  socket: WebSocket,
  code: CollaborationErrorCode,
  updateId?: string,
) {
  send(socket, {
    version: 1,
    type: "error",
    requestId: randomUUID(),
    code,
    updateId,
  });
}

function errorCode(error: unknown): CollaborationErrorCode {
  if (error instanceof AccessDenied) return "FORBIDDEN";
  if (!(error instanceof JournalError)) return "UNAVAILABLE";
  switch (error.code) {
    case "document_missing":
    case "document_deleted":
      return "NOT_FOUND";
    case "invalid_update":
      return "INVALID_STATE";
    case "update_id_conflict":
      return "CONFLICT";
  }
}

class AccessDenied extends Error {}

function reject(socket: Duplex, status: number) {
  socket.end(
    `HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
  );
}

function validOrigin(request: IncomingMessage) {
  const origin = request.headers.origin;
  if (origin === undefined) return true;
  const host = request.headers.host;
  return origin === `http://${host}` || origin === `https://${host}`;
}

export function attachCollaboration(
  server: Server,
  pool: Pool,
  authorize: CollaborationAuthorizer = () => null,
): () => void {
  const journal = new CollaborationJournal(pool);
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: maxFrameBytes,
    perMessageDeflate: false,
  });
  const rooms = new Map<string, Room>();
  const upgrading = new Set<Duplex>();
  let stopping = false;

  async function authorized(peer: Peer, key: DocumentKey) {
    if (peer.socket.readyState !== WebSocket.OPEN) return null;
    try {
      const role = await authorize(peer.request, key);
      if (role) return role;
      sendError(peer.socket, "FORBIDDEN");
      peer.socket.close(1008, "Access revoked");
    } catch {
      sendError(peer.socket, "UNAVAILABLE");
      peer.socket.close(1011, "Authorization unavailable");
    }
    return null;
  }

  function join(socket: WebSocket, request: IncomingMessage, key: DocumentKey) {
    const roomId = `${key.workspaceId}/${key.fileId}`;
    const room: Room = rooms.get(roomId) ?? {
      peers: new Set(),
      tail: Promise.resolve(),
      pending: 0,
      queuedBytes: 0,
    };
    rooms.set(roomId, room);
    const peer: Peer = { socket, request, ready: false };
    room.peers.add(peer);

    function prune() {
      if (!room.peers.size && !room.pending) rooms.delete(roomId);
    }

    // Serialize the snapshot-to-live transition and committed broadcasts per file.
    // A reconnect therefore sees every local commit in its snapshot or afterwards.
    function enqueue(
      bytes: number,
      run: () => Promise<void>,
      updateId?: string,
    ) {
      if (room.pending >= 128 || room.queuedBytes + bytes > maxQueuedBytes) {
        sendError(socket, "RESOURCE_EXHAUSTED", updateId);
        socket.close(1013, "Room busy");
        return;
      }
      room.pending++;
      room.queuedBytes += bytes;
      room.tail = room.tail.then(async () => {
        try {
          if (socket.readyState === WebSocket.OPEN) await run();
        } catch (error) {
          const code = errorCode(error);
          sendError(socket, code, updateId);
          if (error instanceof AccessDenied && error.message === "revoked") {
            socket.close(1008, "Access revoked");
          } else if (updateId && code === "UNAVAILABLE") {
            // If the COMMIT response was lost, a retry can find the receipt.
            // Peers need a fresh snapshot to recover that possible commit.
            for (const member of room.peers)
              member.socket.close(1012, "Refresh document state");
          } else if (!peer.ready || code === "NOT_FOUND")
            socket.close(1011, "Rejoin required");
        } finally {
          room.pending--;
          room.queuedBytes -= bytes;
          prune();
        }
      });
    }

    socket.on("error", () => socket.terminate());
    socket.on("close", () => {
      room.peers.delete(peer);
      prune();
    });
    enqueue(0, async () => {
      const state = await journal.recover(key);
      if (!(await authorized(peer, key))) return;
      send(socket, {
        version: 1,
        type: "snapshot",
        fileId: key.fileId,
        revision: state.revision.toString(),
        update: Buffer.from(state.update).toString("base64"),
      });
      peer.ready = true;
    });

    socket.on("message", (data, isBinary) => {
      if (isBinary || !Buffer.isBuffer(data)) {
        socket.close(1003, "Expected JSON text");
        return;
      }
      let parsed;
      try {
        parsed = clientUpdateSchema.safeParse(
          JSON.parse(data.toString("utf8")),
        );
      } catch {
        sendError(socket, "INVALID_STATE");
        return;
      }
      if (!parsed.success) {
        sendError(socket, "INVALID_STATE");
        return;
      }
      const { updateId, update } = parsed.data;
      enqueue(
        data.byteLength,
        async () => {
          const saved = await journal.append(
            key,
            updateId,
            Buffer.from(update, "base64"),
            async (client) => {
              const role = await authorize(peer.request, key, client);
              if (!role) throw new AccessDenied("revoked");
              if (role === "viewer") throw new AccessDenied("read only");
            },
          );
          const delivery = {
            version: 1,
            fileId: key.fileId,
            updateId,
            revision: saved.revision.toString(),
          } as const;
          send(socket, { ...delivery, type: "durabilityAck" });
          if (saved.duplicate) return;
          await Promise.all(
            [...room.peers].map(async (other) => {
              if (
                other !== peer &&
                other.ready &&
                (await authorized(other, key))
              ) {
                send(other.socket, { ...delivery, type: "update", update });
              }
            }),
          );
        },
        updateId,
      );
    });
  }

  async function upgrade(
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ) {
    socket.on("error", () => socket.destroy());
    const route = path.exec(request.url ?? "");
    if (!route) return reject(socket, 404);
    if (!validOrigin(request)) return reject(socket, 403);
    if (stopping || upgrading.size + wss.clients.size >= maxConnections)
      return reject(socket, 503);
    upgrading.add(socket);
    const key = {
      workspaceId: route[1].toLowerCase(),
      fileId: route[2].toLowerCase(),
    };
    try {
      if (!(await authorize(request, key))) return reject(socket, 403);
      if (!socket.destroyed && !stopping) {
        wss.handleUpgrade(request, socket, head, (ws) =>
          join(ws, request, key),
        );
      }
    } catch {
      reject(socket, 503);
    } finally {
      upgrading.delete(socket);
    }
  }

  server.on("upgrade", upgrade);
  let checking = false;
  const interval = setInterval(async () => {
    if (checking) return;
    checking = true;
    try {
      await Promise.all(
        [...rooms].map(async ([id, room]) => {
          const [workspaceId, fileId] = id.split("/");
          await Promise.all(
            [...room.peers].map((peer) =>
              authorized(peer, { workspaceId, fileId }),
            ),
          );
        }),
      );
    } finally {
      checking = false;
    }
  }, 30_000);
  interval.unref();

  return () => {
    stopping = true;
    clearInterval(interval);
    server.off("upgrade", upgrade);
    for (const socket of upgrading) socket.destroy();
    for (const socket of wss.clients) socket.terminate();
    wss.close();
  };
}
