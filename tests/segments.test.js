import assert from "node:assert/strict";
import test from "node:test";
import { Room } from "../src/server/room.js";
import { digest, LEASE_MS } from "../src/server/http.js";
import { readSegment, SegmentBuffer } from "../src/server/segments.js";
import { createApp, publisher, receiverAnswer } from "./sfu-fixture.js";

const silent = "video/webm;codecs=vp8";
const withSound = "video/webm;codecs=vp8,opus";
// Independent live WebM recordings encoded by ffmpeg (16x16 blue VP8 frame,
// with and without an Opus track). No encoder is required to run these tests.
const video = Buffer.from("GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwH/////////EU2bdKtNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHLTbuMU6uEElTDZ1OsggEY7AEAAAAAAABoAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmpSrXsYMPQkBNgIxMYXZmNjEuNy4xMDNXQYxMYXZmNjEuNy4xMDMWVK5ryK4BAAAAAAAAP9eBAXPFiPr8Az+wjYldnIEAIrWcg3VuZIiBAIaFVl9WUDiDgQEj44OEO5rKAOCQsIEQuoEQmoECVbCEVbmBARJUw2fXc3OfY8CAZ8iZRaOHRU5DT0RFUkSHjExhdmY2MS43LjEwM3NzsmPAi2PFiPr8Az+wjYldZ8ihRaOHRU5DT0RFUkSHlExhdmM2MS4xOS4xMDEgbGlidnB4H0O2dcLngQCjvYEAAICwAgCdASoQABAAAEcIhYWImYSIAgICdaoD+AIM/fsA/v9NEv/8SqfxKp/Eqn/xKp/9GH8MP4Yf3hA=", "base64");
const audioVideo = Buffer.from("GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQRChYECGFOAZwH/////////EU2bdKtNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHLTbuMU6uEElTDZ1OsggF+7AEAAAAAAABoAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmpSrXsYMPQkBNgIxMYXZmNjEuNy4xMDNXQYxMYXZmNjEuNy4xMDMWVK5rQK2uAQAAAAAAAD/XgQFzxYhY1X7qpcU35pyBACK1nIN1bmSIgQCGhVZfVlA4g4EBI+ODhDuaygDgkLCBELqBEJqBAlWwhFW5gQGuAQAAAAAAAFzXgQJzxYgMpo3r1N5OIpyBACK1nIN1bmSIgQCGhkFfT1BVU1aqg2MuoFa7hATEtACDgQLhkZ+BAbWIQOdwAAAAAABiZIEQY6KTT3B1c0hlYWQBATgBgLsAAAAAABJUw2dAjXNzn2PAgGfImUWjh0VOQ09ERVJEh4xMYXZmNjEuNy4xMDNzc7JjwItjxYhY1X7qpcU35mfIoUWjh0VOQ09ERVJEh5RMYXZjNjEuMTkuMTAxIGxpYnZweHNzs2PAi2PFiAymjevU3k4iZ8iiRaOHRU5DT0RFUkSHlUxhdmM2MS4xOS4xMDEgbGlib3B1cx9DtnVAyeeBAKOSggAAgGgL5ME27MWNjElIQmzQo72BAACAsAIAnQEqEAAQAABHCIWFiJmEiAICAnWqA/gCDP37AP7/TRL//Eqn8SqfxKp/8Sqf/Rh/DD+GH94Qo5SCABWAaAfJcifhROpV8fDA0TIpMKOTggApgGgHyXnIyVfAohIj+lkgcKOTggA9gGgHyXnIyVfAohIj+lkgcKOTggBRgGgHyXnIyVfAohIj+lkgcKCcoZOCAGUAaAfJecjJV8CiEiP6WSBwdaKEAM3+YA==", "base64");
const post = (app, path, token, body = {}) => app.request(path, { token, body });

async function start(app) {
  const { status, body: room } = await post(app, "channels", null, { ...publisher, fallbackMime: silent });
  assert.equal(status, 201);
  const path = "channels/" + room.id;
  assert.equal((await post(app, path + "/ready", room.token)).body.fallbackDemand, false);
  return { ...room, path };
}

function mediaRequest(app, room, token, body, { after, origin = "https://cast.example" } = {}) {
  const headers = { origin, authorization: "Bearer " + token };
  if (body) headers["Content-Type"] = "video/webm";
  const suffix = after ? "?after=" + encodeURIComponent(after) : "";
  return app.raw(room.path + "/segment" + suffix, { method: body ? "POST" : "GET", headers, body });
}

async function join(app, room) {
  const r = await post(app, room.path + "/join", null, { password: room.password, supportsFallback: true });
  assert.equal(r.status, 200);
  assert.equal(r.body.fallbackMime, silent);
  assert.match(r.body.diagnosticId, /^[0-9a-f-]{36}$/);
  assert.notEqual(r.body.diagnosticId, r.body.token);
  return r.body;
}

test("fallback streams the same in-memory WebM to authorized seats and stops on last leave", async t => {
  const app = createApp(t);
  const room = await start(app);
  const a = await join(app, room);
  const b = await join(app, room);
  const c = await join(app, room);
  assert.ok(a.sessionDescription);
  assert.equal((await mediaRequest(app, room, room.token, video)).status, 409);
  assert.equal((await mediaRequest(app, room, a.token)).status, 401);
  for (const invalid of [{ reason: "free text" }, { step: null }, { extra: "ignored?" }]) {
    assert.equal((await post(app, room.path + "/fallback", a.token, invalid)).status, 400);
  }
  assert.equal((await mediaRequest(app, room, room.token, video)).status, 409);
  assert.equal((await post(app, room.path + "/fallback", room.token)).status, 401);
  assert.equal((await post(app, room.path + "/answer", b.token, { sessionDescription: receiverAnswer })).status, 200);
  assert.equal((await post(app, room.path + "/fallback", a.token, { reason: "ice_failed", step: "connect" })).status, 200);
  for (const token of [a.token, b.token]) {
    const r = await post(app, room.path + "/fallback", token);
    assert.deepEqual(r.body, { ok: true, fallbackMime: silent });
  }
  assert.equal((await app.raw(room.path + "/fallback", {
    method: "POST", headers: { Authorization: "Bearer " + b.token },
  })).status, 200);
  assert.equal((await post(app, room.path + "/heartbeat", a.token)).body.viewers, 3);
  assert.equal((await post(app, room.path + "/heartbeat", room.token)).body.fallbackDemand, true);
  assert.equal((await mediaRequest(app, room, room.token)).status, 401);
  assert.equal((await mediaRequest(app, room, a.token, video)).status, 401);
  assert.equal((await mediaRequest(app, room, a.token, undefined, { origin: "https://outside.test" })).status, 403);
  assert.equal((await mediaRequest(app, room, room.token, video)).status, 200);
  assert.equal((await mediaRequest(app, room, room.token, video)).status, 429);
  let cursor;
  for (const token of [a.token, b.token]) {
    const r = await mediaRequest(app, room, token);
    assert.equal(r.status, 200);
    assert.match(r.headers.get("Cache-Control"), /no-store/);
    assert.equal(r.headers.get("Cross-Origin-Resource-Policy"), "same-origin");
    assert.equal(r.headers.get("Content-Type"), "video/webm");
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), video);
    cursor ??= r.headers.get("X-Cast-Cursor");
    assert.equal(r.headers.get("X-Cast-Cursor"), cursor);
    assert.equal((await mediaRequest(app, room, token, undefined, { after: cursor })).status, 204);
  }
  assert.equal((await mediaRequest(app, room, c.token)).status, 401);
  assert.equal((await post(app, room.path + "/leave", a.token)).status, 200);
  assert.equal((await mediaRequest(app, room, a.token)).status, 401);
  assert.equal((await post(app, room.path + "/heartbeat", room.token)).body.fallbackDemand, true);
  assert.equal((await post(app, room.path + "/leave", b.token)).status, 200);
  assert.equal((await post(app, room.path + "/heartbeat", room.token)).body.fallbackDemand, false);
  assert.equal((await post(app, room.path + "/fallback", c.token)).status, 200);
  assert.equal((await mediaRequest(app, room, c.token)).status, 204);
  await post(app, room.path + "/leave", room.token);
  assert.equal((await mediaRequest(app, room, c.token)).status, 404);
});

test("SFU allocation and answer failures retain a single authorized fallback seat", async t => {
  const app = createApp(t);
  const room = await start(app);
  for (const operation of ["sessions/new", "tracks/new"]) {
    app.failNextSfu(operation);
    const v = await join(app, room);
    assert.equal(v.sessionDescription, null);
    assert.equal((await post(app, room.path + "/fallback", v.token)).status, 200);
    assert.equal((await post(app, room.path + "/leave", v.token)).status, 200);
  }
  const viewer = await join(app, room);
  app.failNextSfu("renegotiate");
  const answer = { sessionDescription: receiverAnswer };
  assert.equal((await post(app, room.path + "/answer", viewer.token, answer)).status, 502);
  assert.equal((await post(app, room.path + "/fallback", viewer.token)).status, 200);
  assert.equal((await post(app, room.path + "/answer", viewer.token, answer)).status, 409);
  assert.equal((await mediaRequest(app, room, viewer.token)).status, 204);
  for (let i = 0; i < 4; i++) await join(app, room);
  const sixth = await post(app, room.path + "/join", null, { password: room.password, supportsFallback: true });
  assert.equal(sixth.status, 409);
  assert.equal((await post(app, room.path + "/heartbeat", room.token)).body.viewers, 5);
});

test("fallback admission shares one SFU deadline and leaves expired-seat cleanup to the alarm", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  let state = {
    id: "fixture", name: "room", fallbackMime: silent, directorySync: null, attempts: {}, cleanup: [],
    publisher: { ready: true, sessionId: "publisher", tracks: publisher.tracks, expires: Date.now() + LEASE_MS },
    viewers: [{ sessionId: "expired-viewer", tracks: [{ mid: "0" }], expires: Date.now() - 1 }],
  };
  let alarmAt;
  const storage = { get: () => structuredClone(state), put(_, value) { state = structuredClone(value); },
    setAlarm(at) { alarmAt = at; } };
  const env = { SFU_APP_ID: "fixture", SFU_APP_SECRET: "fixture-secret",
    DIRECTORY: { idFromName: n => n, get: () => ({ fetch: () => new Response() }) } };
  const room = new Room({ storage }, env);
  state.passwordMac = await room.signPassword(state.id, "1234");
  const makeRequest = () => new Request("https://room/fixture/join", {
    method: "POST", body: JSON.stringify({ password: "1234", supportsFallback: true }),
  });

  const cutoff = new AbortController();
  const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
  const deadlines = [];
  t.mock.method(AbortSignal, "timeout", ms => {
    deadlines.push(ms);
    return ms === 5500 ? cutoff.signal : nativeTimeout(ms);
  });
  const operations = [];
  const budgetSignals = [];
  const started = Promise.withResolvers();
  let subscriptionAborted = false;
  t.mock.method(globalThis, "fetch", async (url, { signal }) => {
    const path = new URL(url).pathname;
    if (path.endsWith("/sessions/new")) {
      operations.push("allocate");
      budgetSignals.push(signal);
      t.mock.timers.tick(4800);
      return Response.json({ sessionId: "allocated" });
    }
    if (path.endsWith("/tracks/new")) {
      operations.push("subscribe");
      budgetSignals.push(signal);
      started.resolve();
      return new Promise((_, reject) => signal.addEventListener("abort", () => {
        subscriptionAborted = true;
        reject(signal.reason);
      }, { once: true }));
    }
    assert.ok(path.endsWith("/expired-viewer/tracks/close"));
    operations.push("close");
    return Response.json({ tracks: [{ mid: "0" }] });
  });
  const queue = Promise.withResolvers();
  room.run(() => queue.promise);
  const joining = room.fetch(makeRequest());
  t.mock.timers.tick(1000);
  queue.resolve();
  await Promise.race([started.promise, joining.then(() => assert.fail("join completed before subscription was attempted"))]);
  assert.equal(budgetSignals.length, 2);
  assert.ok(budgetSignals.every(signal => signal === cutoff.signal));
  assert.deepEqual(deadlines, [5500]);
  t.mock.timers.tick(700);
  cutoff.abort(new DOMException("Deadline exceeded", "TimeoutError"));
  const response = await joining;
  assert.equal(response.status, 200);
  const seat = await response.json();
  assert.ok(seat.token);
  assert.equal(seat.sessionDescription, null);
  assert.equal(subscriptionAborted, true);
  assert.deepEqual(operations, ["allocate", "subscribe"]);
  assert.equal(state.cleanup.length, 1);
  assert.ok(alarmAt > Date.now());
  const switched = await room.fetch(new Request("https://room/fixture/fallback", {
    method: "POST", headers: { Authorization: "Bearer " + seat.token }, body: "{}",
  }));
  assert.equal(switched.status, 200);
  t.mock.timers.tick(alarmAt - Date.now());
  await room.alarm();
  assert.deepEqual(operations, ["allocate", "subscribe", "close"]);
  assert.equal(state.cleanup.length, 0);

  // A request delayed past the budget must not start an orphan SFU session.
  const waiting = Promise.withResolvers();
  room.run(() => waiting.promise);
  const late = room.fetch(makeRequest());
  t.mock.timers.tick(7000);
  waiting.resolve();
  assert.equal((await (await late).json()).sessionDescription, null);
  assert.deepEqual(operations, ["allocate", "subscribe", "close"]);
});

test("fallback MIME matches original tracks and recordings contain independent WebM initialization", async t => {
  const app = createApp(t);
  for (const fallbackMime of [withSound, "video/mp4", "", null]) {
    assert.equal((await post(app, "channels", null, { ...publisher, fallbackMime })).status, 400);
  }
  const sessionDescription = { ...publisher.sessionDescription, sdp: publisher.sessionDescription.sdp +
    "m=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:1\r\na=sendonly\r\na=rtpmap:111 opus/48000/2\r\n" };
  const publication = { sessionDescription, tracks: [...publisher.tracks, { kind: "audio", mid: "1" }] };
  assert.equal((await post(app, "channels", null, { ...publication, fallbackMime: silent })).status, 400);
  const r = await post(app, "channels", null, { ...publication, fallbackMime: withSound });
  assert.equal(r.status, 201);
  const path = "channels/" + r.body.id;
  await post(app, path + "/ready", r.body.token);
  const accepted = await post(app, path + "/join", null, { password: r.body.password, supportsFallback: true });
  assert.equal(accepted.body.fallbackMime, withSound);
  await post(app, path + "/fallback", accepted.body.token);
  assert.equal((await mediaRequest(app, { path }, r.body.token, audioVideo)).status, 200);
  const signal = new AbortController().signal;
  for (const body of [video, audioVideo]) {
    assert.deepEqual(Buffer.from(await readSegment(new Request("https://test", { method: "POST", body }), signal)), body);
  }
  for (const bad of [new Uint8Array(), video.subarray(100), video.subarray(0, 18), new Uint8Array(768 * 1024 + 1)]) {
    await assert.rejects(readSegment(new Request("https://test", { method: "POST", body: bad }), signal),
      error => error.status === (bad.length > 768 * 1024 ? 413 : 400));
  }
  const hugeHeader = Buffer.concat([Buffer.from("1a45dfa341014282847765626d", "hex"), Buffer.alloc(280)]);
  await assert.rejects(readSegment(new Request("https://test", { method: "POST", body: hugeHeader }), signal),
    error => error.code === "BAD_REQUEST");
});

test("ring order, stale cursors, room restart and paused producers do not stick on an old frame", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const ring = new SegmentBuffer();
  const request = new Request("https://test", { method: "POST", headers: { "Content-Type": "video/webm" } });
  const add = (r, bytes) => {
    const lease = r.begin(request);
    r.finish(lease, bytes);
    r.release(lease);
    return r.read(null, "viewer").headers.get("X-Cast-Cursor");
  };
  const first = add(ring, video);
  t.mock.timers.tick(1500);
  const second = add(ring, audioVideo);
  t.mock.timers.tick(1500);
  add(ring, video);
  assert.equal(ring.read(first, "viewer").headers.get("X-Cast-Cursor"), second);
  t.mock.timers.tick(1500);
  const newest = add(ring, video);
  assert.equal(ring.read(first, "viewer").headers.get("X-Cast-Cursor"), newest);
  t.mock.timers.tick(8000);
  assert.equal(ring.read(null, "viewer").status, 204);
  const cold = new SegmentBuffer();
  assert.equal(cold.read(first, "viewer").status, 204);
  const latest = add(cold, video);
  assert.notEqual(latest, first);
  assert.equal(cold.read(first, "viewer").headers.get("X-Cast-Cursor"), latest);
  cold.clear();
});

test("an unfinished upload does not block leaving and never persists bytes", async () => {
  const publisherToken = crypto.randomUUID(), viewerToken = crypto.randomUUID();
  const expires = Date.now() + LEASE_MS;
  let state = { id: "fixture", name: "room", fallbackMime: silent, directorySync: null, cleanup: [],
    publisher: { key: await digest(publisherToken), ready: true, expires },
    viewers: [{ key: await digest(viewerToken), ready: true, fallback: true, expires }] };
  let writes = 0;
  const storage = { get: () => structuredClone(state), setAlarm() {},
    put(_, value) { writes++; state = structuredClone(value); } };
  const env = { DIRECTORY: { idFromName: n => n, get: () => ({ fetch: () => new Response() }) } };
  let room = new Room({ storage }, env);
  const call = (path, token, body, contentType) => room.fetch(new Request("https://room/fixture/" + path, {
    method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": contentType },
    duplex: "half", body,
  }));
  assert.equal((await call("segment", publisherToken, video, "video/webm")).status, 200);
  const get = () => room.fetch(new Request("https://room/fixture/segment", { headers: { Authorization: "Bearer " + viewerToken } }));
  assert.equal((await get()).status, 200);
  assert.equal(writes, 0);
  room.segments.clear();
  room = new Room({ storage }, env);
  assert.equal((await get()).status, 204);
  state.viewers[0].expires = Date.now() - 1;
  assert.equal((await get()).status, 401);
  assert.equal((await call("segment", publisherToken, video, "video/webm")).status, 409);
  state.viewers[0].expires = expires;
  let started;
  const pulling = new Promise(resolve => { started = resolve; });
  const held = new ReadableStream({ pull() { started(); } }, { highWaterMark: 0 });
  const upload = call("segment", publisherToken, held, "video/webm");
  await pulling;
  await Promise.resolve();
  const leaving = await call("leave", viewerToken, "{}", "application/json");
  assert.equal(leaving.status, 200);
  assert.equal((await upload).status, 409);
  assert.equal(state.viewers.length, 0);
});
