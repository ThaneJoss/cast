import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { Room } from "../src/server/room.js";
import { digest, LEASE_MS } from "../src/server/http.js";
import { createApp, publisher, receiverAnswer } from "./sfu-fixture.js";

const mime = "video/webm;codecs=vp8";
test("publisher demand watches notify on authorized changes and preserve each viewer's demand", { timeout: 12000 }, async t => {
  const app = createApp(t);
  const { body: room } = await app.request("channels", { body: { ...publisher, fallbackMime: mime } });
  const path = "channels/" + room.id + "/";
  const call = (action, token, body = {}) => app.request(path + action, { token, body });
  const watch = known => call("demand", room.token, { known });
  const ready = await call("ready", room.token);
  assert.equal(ready.body.demandWatch, true);
  assert.equal((await call("demand", room.token, { known: "false" })).status, 400);
  assert.equal((await call("demand", "00000000-0000-4000-8000-000000000000", { known: false })).status, 401);
  const cross = await app.raw(path + "demand", { method: "POST", headers: {
    origin: "https://outside.test", authorization: "Bearer " + room.token, "content-type": "application/json",
  }, body: '{"known":false}' });
  assert.equal(cross.status, 403);
  const opts = { password: room.password, supportsFallback: true, fastStart: true };
  const notify = watch(false);
  const wrong = await call("join", undefined, { ...opts, password: "not the code" });
  assert.equal(wrong.status, 403);
  assert.equal((await call("heartbeat", room.token)).body.fallbackDemand, false);
  const primary = (await call("join", undefined, opts)).body;
  assert.equal(primary.fastStart, true);
  assert.deepEqual((await notify).body, { fallbackDemand: true });
  assert.equal((await call("demand", primary.token, { known: false })).status, 401);
  assert.equal((await app.raw(path + "segment", { headers: { authorization: "Bearer " + primary.token } })).status, 401);
  const off = watch(true);
  await call("playback", primary.token, { event: "first-frame", path: "webrtc" });
  assert.deepEqual((await off).body, { fallbackDemand: false });
  const other = (await call("join", undefined, opts)).body;
  const last = (await call("join", undefined, opts)).body;
  await call("fallback", last.token);
  await call("leave", other.token);
  assert.equal((await watch(false)).body.fallbackDemand, true);
  const afterLast = watch(true);
  await call("leave", last.token);
  assert.equal((await afterLast).body.fallbackDemand, false);
  for (let i = 0; i < 4; i++) {
    const legacy = await call("join", undefined, { password: room.password });
    assert.equal(legacy.status, 200);
    assert.equal(legacy.body.fastStart, undefined);
  }
  assert.equal((await call("join", undefined, opts)).body.code, "CHANNEL_FULL");
  assert.equal((await call("heartbeat", room.token)).body.fallbackDemand, false);
  // A publisher long poll ends when its own room is closed.
  const closing = watch(false);
  await call("leave", room.token);
  assert.equal((await closing).status, 404);
});

async function isolatedRoom() {
  const token = crypto.randomUUID();
  let state = { id: "room", fallbackMime: mime, viewers: [], cleanup: [], attempts: {}, directorySync: null,
    publisher: { key: await digest(token), ready: true, expires: Date.now() + LEASE_MS, tracks: publisher.tracks } };
  const storage = { get: () => structuredClone(state), put(_, value) { state = structuredClone(value); }, setAlarm() {} };
  const room = new Room({ storage }, { SFU_APP_ID: "fixture", SFU_APP_SECRET: "secret",
    DIRECTORY: { idFromName: n => n, get: () => ({ fetch: () => new Response() }) } });
  state.passwordMac = await room.signPassword("room", "1234");
  function post(action, token, body, signal) {
    return room.fetch(new Request("https://room/room/" + action, {
      method: "POST", headers: { Authorization: "Bearer " + token }, body: JSON.stringify(body), signal,
    }));
  }
  return { room, token, post, snapshot: () => structuredClone(state) };
}

async function watchStarted(room, previous) {
  for (let i = 0; i < 1000; i++) {
    if (room.demandWaiter && room.demandWaiter !== previous) return room.demandWaiter;
    await setImmediate();
  }
  assert.fail("demand watch did not register");
}

test("a committed fast seat wakes the publisher before slow SFU allocation returns", async t => {
  const click = Date.now();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: click });
  const { room, token, post, snapshot } = await isolatedRoom();
  const watch = post("demand", token, { known: false });
  await watchStarted(room);
  const cutoff = new AbortController();
  const deadlines = [];
  t.mock.method(AbortSignal, "timeout", ms => { deadlines.push(ms); return cutoff.signal; });
  const started = Promise.withResolvers();
  t.mock.method(globalThis, "fetch", async (url, { signal }) => {
    assert.ok(url.endsWith("/sessions/new"));
    assert.equal(signal, cutoff.signal);
    started.resolve();
    await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    throw signal.reason;
  });
  const queued = Promise.withResolvers();
  room.run(() => queued.promise);
  let joined = false;
  const joining = post("join", "none", { password: "1234", supportsFallback: true, fastStart: true })
    .then(res => { joined = true; return res; });
  t.mock.timers.tick(250);
  queued.resolve();
  await started.promise;
  assert.deepEqual(await (await watch).json(), { fallbackDemand: true });
  assert.equal(snapshot().viewers.length, 1);
  assert.equal(snapshot().viewers[0].playbackHealth.startedAt, click);
  assert.equal(snapshot().viewers[0].playbackHealth.authorizedAt, click + 250);
  assert.equal(joined, false);
  assert.deepEqual(deadlines, [1150]);
  t.mock.timers.tick(1150);
  cutoff.abort(new DOMException("SFU timed out", "TimeoutError"));
  const seat = await (await joining).json();
  assert.ok(seat.token);
  assert.equal(seat.sessionDescription, null);
  assert.equal(seat.fastStart, true);
  const waiting = post("demand", token, { known: true });
  await watchStarted(room);
  const until = snapshot().viewers[0].warmUntil;
  t.mock.timers.tick(until - Date.now());
  await room.alarm();
  assert.deepEqual(await (await waiting).json(), { fallbackDemand: false });
  assert.equal(snapshot().viewers[0].warmUntil, undefined);
});

test("publisher watches release on replacement, abort and the twenty-second deadline without renewing the lease", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const { room, token, post, snapshot } = await isolatedRoom();
  const expires = snapshot().publisher.expires;
  const first = post("demand", token, { known: false });
  const initial = await watchStarted(room);
  const controller = new AbortController();
  const next = post("demand", token, { known: false }, controller.signal);
  await watchStarted(room, initial);
  assert.equal((await first).status, 200);
  controller.abort();
  assert.equal((await next).status, 200);
  assert.equal(room.demandWaiter, undefined);
  const timeout = post("demand", token, { known: false });
  await watchStarted(room);
  t.mock.timers.tick(20000);
  assert.deepEqual(await (await timeout).json(), { fallbackDemand: false });
  assert.equal(snapshot().publisher.expires, expires);
  assert.equal(room.demandWaiter, undefined);
});

test("a stalled fast answer frees the room queue in time to activate HTTPS", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { post } = await isolatedRoom();
  const started = Promise.withResolvers();
  const cutoff = new AbortController();
  const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, "timeout", ms => ms === 600 ? cutoff.signal : nativeTimeout(ms));
  let attempts = 0;
  t.mock.method(globalThis, "fetch", async (url, { signal }) => {
    if (url.endsWith("/sessions/new")) return Response.json({ sessionId: "fixture-session" });
    if (url.endsWith("/tracks/new")) return Response.json({ sessionDescription: publisher.sessionDescription,
      tracks: [{ mid: "0", trackName: "screen" }] });
    assert.ok(url.endsWith("/renegotiate"));
    attempts++;
    assert.equal(signal, cutoff.signal);
    started.resolve();
    await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    throw signal.reason;
  });
  const seat = await (await post("join", "", { password: "1234", supportsFallback: true, fastStart: true })).json();
  assert.ok(seat.sessionDescription);
  t.mock.timers.tick(1900);
  const answerBody = { sessionDescription: receiverAnswer };
  const first = post("answer", seat.token, answerBody);
  await Promise.race([started.promise, first.then(() => assert.fail("renegotiation did not start"))]);
  const late = post("answer", seat.token, answerBody);
  const fallback = post("fallback", seat.token, {});
  t.mock.timers.tick(600);
  cutoff.abort(new DOMException("Timed out", "TimeoutError"));
  assert.equal((await first).status, 502);
  assert.equal((await late).status, 503);
  assert.equal((await fallback).status, 200);
  assert.equal(attempts, 1);
});
