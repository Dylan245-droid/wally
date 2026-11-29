// Smoke test for the WAlLY signaling function (api/index.js).
// Calls the request handlers directly (no HTTP server) using Node's fetch
// API primitives. Validates the room/SDP round-trips the WebRTC fallback
// depends on, plus static file serving through the same function.
//
//   node tests/api.test.mjs

const api = await import(
  new URL("../api/index.js", import.meta.url).href
);

function req(method, path, body) {
  return new Request(`http://localhost${path}`, {
    method,
    ...(body
      ? {
          body: JSON.stringify(body),
          headers: { "content-type": "application/json" },
        }
      : {}),
  });
}

// Mirrors Vercel's Node runtime: `request.url` is a bare PATH, not an
// absolute URL. Regression guard for the ERR_INVALID_URL production bug.
function prodReq(method, path, body) {
  const headers = new Headers({
    host: "wally.vercel.app",
    "x-forwarded-proto": "https",
    ...(body ? { "content-type": "application/json" } : {}),
  });
  return {
    url: path,
    method,
    headers,
    json: async () => body,
  };
}

let pass = 0;
let fail = 0;
function check(label, cond) {
  if (cond) pass++;
  else {
    fail++;
    console.log(`FAIL: ${label}`);
  }
}

// 1. Create room
let res = await api.POST(req("POST", "/api/rooms"));
check("create room 200", res.status === 200);
const { roomId } = await res.json();
check("roomId returned", typeof roomId === "string" && roomId.length >= 8);

// 2. Room info before any SDP
res = await api.GET(req("GET", `/api/rooms/${roomId}`));
let data = await res.json();
check("room info hasOffer false", res.status === 200 && data.hasOffer === false);

// 3. Offer round-trip + non-consuming poll
res = await api.POST(
  req("POST", `/api/rooms/${roomId}/sdp`, { type: "offer", sdp: "v=0 offer-sdp" })
);
check("post offer 200", res.status === 200);
res = await api.GET(req("GET", `/api/rooms/${roomId}/sdp?type=offer`));
data = await res.json();
check("get offer", res.status === 200 && data.sdp === "v=0 offer-sdp");
res = await api.GET(req("GET", `/api/rooms/${roomId}/sdp?type=offer`));
data = await res.json();
check("offer poll non-consuming", data.sdp === "v=0 offer-sdp");

// 4. Answer round-trip (offer untouched)
res = await api.POST(
  req("POST", `/api/rooms/${roomId}/sdp`, { type: "answer", sdp: "v=0 answer-sdp" })
);
check("post answer 200", res.status === 200);
res = await api.GET(req("GET", `/api/rooms/${roomId}/sdp?type=answer`));
data = await res.json();
check("get answer", data.sdp === "v=0 answer-sdp");
res = await api.GET(req("GET", `/api/rooms/${roomId}/sdp?type=offer`));
data = await res.json();
check("offer still present after answer", data.sdp === "v=0 offer-sdp");

// 5. Validation + missing room
res = await api.POST(
  req("POST", `/api/rooms/${roomId}/sdp`, { type: "bogus", sdp: "x" })
);
check("invalid type 400", res.status === 400);
res = await api.GET(req("GET", `/api/rooms/deadbeefdeadbeef/sdp?type=offer`));
check("missing room 404", res.status === 404);

// 6. Static files through the same function
res = await api.GET(req("GET", "/"));
const html = await res.text();
check(
  "static / serves index.html",
  res.status === 200 && (html.includes("<!DOCTYPE") || html.includes("<html"))
);
for (const p of [
  "/client.js",
  "/webrtc.js",
  "/shared/frames.js",
  "/pkg/orbit_wasm.js",
  "/pkg/orbit_wasm_bg.wasm",
]) {
  const r2 = await api.GET(req("GET", p));
  check(`static ${p}`, r2.status === 200);
}

// 7. Traversal guard
res = await api.GET(req("GET", "/static/..%2f..%2fpackage.json"));
check("traversal guarded", res.status === 404);

console.log(`${pass}/${pass + fail} api tests passed`);
if (fail > 0) process.exit(1);

// ---- 8. Vercel-style requests (relative URL) — full round-trip ------------
let vpass = 0;
let vfail = 0;
function vcheck(label, cond) {
  if (cond) vpass++;
  else {
    vfail++;
    console.log(`FAIL(prod-style): ${label}`);
  }
}
res = await api.POST(prodReq("POST", "/api/rooms"));
vcheck("prod-style create room", res.status === 200);
const vRoom = (await res.json()).roomId;
res = await api.POST(
  prodReq("POST", `/api/rooms/${vRoom}/sdp`, { type: "offer", sdp: "v=0 p-offer" })
);
vcheck("prod-style post offer", res.status === 200);
res = await api.GET(prodReq("GET", `/api/rooms/${vRoom}/sdp?type=offer`));
const vd = await res.json();
vcheck("prod-style get offer", vd.sdp === "v=0 p-offer");
res = await api.POST(
  prodReq("POST", `/api/rooms/${vRoom}/sdp`, { type: "answer", sdp: "v=0 p-answer" })
);
vcheck("prod-style post answer", res.status === 200);
res = await api.GET(prodReq("GET", `/api/rooms/${vRoom}/sdp?type=answer`));
vcheck("prod-style get answer", (await res.json()).sdp === "v=0 p-answer");
res = await api.GET(prodReq("GET", "/"));
vcheck("prod-style static /", res.status === 200 && (await res.text()).includes("<"));

console.log(`${vpass}/${vpass + vfail} prod-style tests passed`);
if (vfail > 0) process.exit(1);
