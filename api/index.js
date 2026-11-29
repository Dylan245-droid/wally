// Vercel serverless function — serves static web files + the WAlLY HTTP
// signaling API. Uses the Web fetch API (Vercel Functions).

import { readFile, stat } from "node:fs/promises";
import { join, dirname, extname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, ".."); // parent of api/, i.e. wally/ root

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".wasm": "application/wasm",
  ".json": "application/json",
  ".css": "text/css",
  ".map": "application/json",
  ".ico": "image/x-icon",
  ".png": "image/png",
  ".svg": "image/svg+xml",
};

/* -------------------------------------------------------------------------- */
/*                        Room store (persistent layer)                        */
/* -------------------------------------------------------------------------- */
//
// Serverless instances are stateless and may be recycled between ANY two
// requests, so the in-memory Map below is ONLY a dev fallback. When Redis env
// vars are present (Upstash direct, or Vercel KV which proxies Upstash), every
// room lives there and survives across invocations/instances.
//
// Room shape: { createdAt: number, sdp: { offer: {sdp,at}|null, answer: {...}|null } }
// SDP is stored type-keyed: sender polls "answer", receiver polls "offer".
// Polling is NON-CONSUMING so polling in a different lambda instance always
// sees the stored value, and re-polls are harmless.

const ROOM_TTL_SECONDS = 1800;

const REDIS_URL =
  process.env.UPSTASH_REDIS_REST_URL ||
  process.env.KV_REST_API_URL ||
  "";
const REDIS_TOKEN =
  process.env.UPSTASH_REDIS_REST_TOKEN ||
  process.env.KV_REST_API_TOKEN ||
  "";

/** Executes a Redis REST command. Returns null if Redis is not configured. */
async function redisCmd(...args) {
  if (!REDIS_URL || !REDIS_TOKEN) return null;
  try {
    const res = await fetch(REDIS_URL, {
      method: "POST",
      headers: {
        authorization: `Bearer ${REDIS_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(args),
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data.result;
  } catch {
    return null;
  }
}

function keyFor(roomId) {
  return `wally:room:${roomId}`;
}

async function roomGet(roomId) {
  const raw = await redisCmd("GET", keyFor(roomId));
  if (raw !== null && raw !== undefined) {
    try {
      return JSON.parse(raw);
    } catch {
      /* fall through to memory */
    }
  }
  if (memRooms) return memRooms.get(roomId) ?? null;
  return null;
}

async function roomSet(roomId, room) {
  if (REDIS_URL && REDIS_TOKEN) {
    await redisCmd(
      "SET",
      keyFor(roomId),
      JSON.stringify(room),
      "EX",
      String(ROOM_TTL_SECONDS)
    );
    return;
  }
  if (memRooms) memRooms.set(roomId, room);
}

async function roomDelete(roomId) {
  if (REDIS_URL && REDIS_TOKEN) {
    await redisCmd("DEL", keyFor(roomId));
    return;
  }
  if (memRooms) memRooms.delete(roomId);
}

// In-memory fallback (single warm instance; local dev without Redis).
const memRooms = REDIS_URL && REDIS_TOKEN ? null : new Map();

function newRoom() {
  return { createdAt: Date.now(), sdp: { offer: null, answer: null } };
}

function randomId() {
  const bytes = new Uint8Array(12);
  if (globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/* -------------------------------------------------------------------------- */
/*                             HTTP plumbing                                   */
/* -------------------------------------------------------------------------- */

// Vercel's Node runtime gives `request.url` as a PATH ("/api/rooms"), unlike
// the Edge runtime which provides an absolute URL. Rebuild an absolute URL.
function urlOf(request) {
  const u = request.url ?? "/";
  if (/^https?:\/\//i.test(u)) return new URL(u);
  const host =
    request.headers?.get?.("x-forwarded-host") ??
    request.headers?.get?.("host") ??
    "localhost";
  const proto = request.headers?.get?.("x-forwarded-proto") ?? "https";
  return new URL(`${proto}://${host}${u.startsWith("/") ? u : `/${u}`}`);
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET,POST,DELETE,OPTIONS",
      "access-control-allow-headers": "content-type,authorization",
      "cache-control": "no-store",
    },
  });
}

async function tryServe(pathname) {
  if (pathname.includes("..")) return null;
  const candidates = [];
  if (pathname === "/" || pathname.endsWith("/")) {
    candidates.push("public/index.html", "web/index.html");
  }
  const clean = pathname.replace(/^\/+/, "");
  candidates.push(join("public", clean), join("web", clean), join("shared", clean));

  for (const rel of candidates) {
    try {
      const abs = join(ROOT, rel);
      const st = await stat(abs);
      if (!st.isFile()) continue;
      const body = await readFile(abs);
      const type = MIME[extname(abs).toLowerCase()] ?? "application/octet-stream";
      return new Response(body, {
        status: 200,
        headers: {
          "content-type": type,
          "cache-control": "no-cache",
          "access-control-allow-origin": "*",
        },
      });
    } catch {
      /* try next candidate */
    }
  }
  return null;
}

async function handler(request) {
  const url = urlOf(request);
  const pathname = url.pathname;

  if (request.method === "OPTIONS") return json({ ok: true });

  // ---- API: POST /api/rooms — create a room -------------------------------
  if (request.method === "POST" && pathname === "/api/rooms") {
    const roomId = randomId();
    await roomSet(roomId, newRoom());
    return json({ roomId, createdAt: Date.now() });
  }

  // ---- API: /api/rooms/:id[/sdp] ------------------------------------------
  const roomMatch = pathname.match(/^\/api\/rooms\/([a-f0-9]{8,64})(\/sdp)?$/i);
  if (roomMatch) {
    const [, roomId, sdpPart] = roomMatch;

    if (request.method === "GET" && !sdpPart) {
      const room = await roomGet(roomId);
      if (!room) return json({ error: "room not found" }, 404);
      return json({
        roomId,
        createdAt: room.createdAt,
        hasOffer: !!room.sdp?.offer,
        hasAnswer: !!room.sdp?.answer,
      });
    }

    if (request.method === "DELETE" && !sdpPart) {
      await roomDelete(roomId);
      return json({ ok: true });
    }

    if (request.method === "POST" && sdpPart) {
      const room = (await roomGet(roomId)) ?? newRoom();
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "invalid JSON body" }, 400);
      }
      const { type, sdp } = body ?? {};
      if ((type !== "offer" && type !== "answer") || typeof sdp !== "string") {
        return json({ error: "expected { type: 'offer'|'answer', sdp }" }, 400);
      }
      room.sdp[type] = { sdp, at: Date.now() };
      await roomSet(roomId, room);
      return json({ ok: true, type });
    }

    if (request.method === "GET" && sdpPart) {
      const room = await roomGet(roomId);
      if (!room) return json({ error: "room not found" }, 404);
      const type = url.searchParams.get("type") ?? "offer";
      if (type !== "offer" && type !== "answer") {
        return json({ error: "type must be offer or answer" }, 400);
      }
      const entry = room.sdp?.[type] ?? null;
      // Non-consuming: the same instance can be polled repeatedly.
      return json({ type, sdp: entry ? entry.sdp : null, at: entry?.at ?? null });
    }
  }

  if (pathname.startsWith("/api/")) return json({ error: "not found" }, 404);

  // ---- Static files --------------------------------------------------------
  const served = await tryServe(pathname);
  if (served) return served;

  return new Response("Not found", { status: 404 });
}

// Vercel Functions (Web fetch API) style exports — named exports ONLY.
// A `default` export switches the Node runtime into legacy (req, res) mode,
// where returning Response objects silently hangs (FUNCTION_INVOCATION_TIMEOUT).
export async function GET(request) {
  return handler(request);
}
export async function POST(request) {
  return handler(request);
}
export async function DELETE(request) {
  return handler(request);
}
export async function OPTIONS(request) {
  return handler(request);
}
