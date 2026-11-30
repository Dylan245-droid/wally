// WAllY static file server + HTTP signaling API.
//
// Serves the web demo and provides room management endpoints:
//   POST   /api/rooms                  -> { roomId }
//   GET    /api/rooms/:id              -> { roomId, createdAt }
//   DELETE /api/rooms/:id              -> { ok: true }
//   POST   /api/rooms/:id/sdp          -> { ok: true } (WebRTC signaling relay)
//   GET    /api/rooms/:id/sdp          -> { sdp, type } or 404 (poll for remote SDP)
//
// The WebTransport server (Rust, port 4433) handles the actual datagram relay.
// This HTTP server (port 8787) is for signaling and static file serving.
//
//   node web/serve.mjs

import { createServer } from "node:http";
import { readFile, readdir } from "node:fs/promises";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";

const ROOT = fileURLToPath(new URL("..", import.meta.url)); // wally/
const PORT = process.env.PORT ?? 8787;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".wasm": "application/wasm",
  ".json": "application/json",
  ".css": "text/css",
  ".map": "application/json",
};

// In-memory room registry: roomId -> { createdAt, peerCount, sdpOffers }
const rooms = new Map();
const ROOM_TTL_MS = 30 * 60 * 1000;

setInterval(() => {
  const now = Date.now();
  for (const [id, room] of rooms) {
    if (now - room.createdAt > ROOM_TTL_MS) rooms.delete(id);
  }
}, 60_000).unref();

function json(res, status, body) {
  res.writeHead(status, {
    "content-type": "application/json",
    "access-control-allow-origin": "*",
  });
  res.end(JSON.stringify(body));
}

async function readBody(req, limit = 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error("body too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function handleApi(url, req, res) {
  const method = req.method;

  // Create room
  if (url.pathname === "/api/rooms" && method === "POST") {
    const id = randomBytes(16).toString("hex");
    rooms.set(id, { createdAt: Date.now() });
    return json(res, 200, { roomId: id });
  }

  // WebRTC signaling — type-keyed, NON-CONSUMING (same protocol as the Vercel
  // function in ../api/index.js):
  //   POST /api/rooms/:id/sdp   { type: "offer"|"answer", sdp }
  //   GET  /api/rooms/:id/sdp?type=offer   -> { type, sdp }
  const sdpMatch = url.pathname.match(/^\/api\/rooms\/([A-Za-z0-9_-]+)\/sdp$/);
  if (sdpMatch) {
    const room = rooms.get(sdpMatch[1]);
    if (!room) return json(res, 404, { error: "room not found" });

    if (method === "POST") {
      const body = await readBody(req);
      const { type, sdp } = JSON.parse(body.toString());
      if (!room.sdp) room.sdp = {};
      room.sdp[type] = { sdp, at: Date.now() };
      return json(res, 200, { ok: true, type });
    }
    if (method === "GET") {
      const type = url.searchParams.get("type") ?? "offer";
      if (type !== "offer" && type !== "answer") {
        return json(res, 400, { error: "type must be offer or answer" });
      }
      const entry = room.sdp?.[type] ?? null;
      return json(res, 200, { type, sdp: entry ? entry.sdp : null });
    }
    return json(res, 405, { error: "method not allowed" });
  }

  // Room info / delete
  const roomMatch = url.pathname.match(/^\/api\/rooms\/([A-Za-z0-9_-]+)$/);
  if (roomMatch) {
    const roomId = roomMatch[1];
    const room = rooms.get(roomId);
    if (!room) return json(res, 404, { error: "room not found" });
    if (method === "DELETE") {
      rooms.delete(roomId);
      return json(res, 200, { ok: true });
    }
    if (method === "GET") {
      return json(res, 200, { roomId, createdAt: room.createdAt });
    }
  }

  return json(res, 404, { error: "not found" });
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (url.pathname.startsWith("/api/")) return handleApi(url, req, res);

// Serve static files
    let path = decodeURIComponent(url.pathname);
    if (path === "/" || path.endsWith("/")) path += "index.html";
    if (path.includes("..")) throw new Error("bad path");

    let file;
    if (path === "/index.html" || path === "/") {
      file = join(ROOT, "web", "index.html");
    } else if (path === "/client.js") {
      file = join(ROOT, "web", "client.js");
    } else if (path === "/frames.js") {
      file = join(ROOT, "shared", "frames.js");
    } else if (path.startsWith("/shared/")) {
      file = join(ROOT, path);
    } else if (path.startsWith("/pkg/")) {
      file = join(ROOT, "web", path);
    } else if (path.startsWith("/dist/")) {
      file = join(ROOT, "web", path);
    } else {
      file = join(ROOT, "web", path);
    }

    const body = await readFile(file);
    res.writeHead(200, {
      "content-type": MIME[extname(file)] ?? "application/octet-stream",
      "cache-control": "no-store",
      "access-control-allow-origin": "*",
    });
    res.end(body);
  } catch {
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`WAllY demo + signaling: http://127.0.0.1:${PORT}/`);
  console.log(`WebTransport server:      https://localhost:4433`);
});
