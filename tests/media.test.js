import assert from "node:assert/strict";
import { test } from "node:test";
import { listRooms, publishScreen, watchRoom } from "../src/client/media.js";

function supplyBrowser(t, peer) {
  const globals = {
    window: new EventTarget(),
    RTCPeerConnection: class { constructor() { return peer; } },
    MediaStream: class { getTracks() { return []; } },
  };
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else delete globalThis[key];
    });
  }
}

test("a cancelled join releases a late seat exactly once without applying its offer", async (t) => {
  const peer = Object.assign(new EventTarget(), { close: t.mock.fn(), setRemoteDescription: t.mock.fn() });
  supplyBrowser(t, peer);
  const requested = Promise.withResolvers();
  const allocation = Promise.withResolvers();
  const calls = [];
  t.mock.method(globalThis, "fetch", async (path, init) => {
    calls.push({ path, init });
    if (path === "/api/ice") return Response.json({ iceServers: [] });
    if (path.endsWith("/join")) {
      requested.resolve();
      return allocation.promise;
    }
    return Response.json({ ok: true });
  });

  const cancel = new AbortController();
  const viewing = watchRoom("channel-1", "12345678", { signal: cancel.signal });
  await requested.promise;
  cancel.abort();
  window.dispatchEvent(new Event("pagehide"));
  assert.equal(peer.close.mock.callCount(), 1);
  allocation.resolve(Response.json({ token: "late-seat", sessionDescription: { type: "offer", sdp: "late" } }));
  await assert.rejects(viewing, { name: "AbortError" });

  assert.deepEqual(calls.map(call => call.path), ["/api/ice", "/api/channels/channel-1/join", "/api/channels/channel-1/leave"]);
  assert.deepEqual(JSON.parse(calls[1].init.body), { password: "12345678" });
  assert.equal(calls[2].init.headers.Authorization, "Bearer late-seat");
  assert.equal(peer.setRemoteDescription.mock.callCount(), 0);
});

async function startPublication(t, options = {}, iceOnly = false) {
  const tracks = ["video", "audio"].map(kind => Object.assign(new EventTarget(), {
    kind, readyState: "live", stop: t.mock.fn(),
  }));
  const stream = { getVideoTracks: () => [tracks[0]], getAudioTracks: () => [tracks[1]], getTracks: () => tracks };
  const gathered = { type: "offer", sdp: "offer with candidates" };
  const answer = { type: "answer", sdp: "negotiated answer" };
  const peer = Object.assign(new EventTarget(), {
    iceGatheringState: "complete", connectionState: "connected",
    addTransceiver: t.mock.fn(track => ({ mid: track.kind === "video" ? "v2" : "a5", sender: { track } })),
    createOffer: () => ({ type: "offer", sdp: "initial offer" }),
    setLocalDescription() { this.localDescription = gathered; },
    setRemoteDescription: t.mock.fn(), close: t.mock.fn(),
  });
  if (iceOnly) {
    delete peer.connectionState;
    peer.iceConnectionState = "checking";
    peer.setRemoteDescription = () => setImmediate(() => {
      peer.iceConnectionState = "completed";
      peer.dispatchEvent(new Event("iceconnectionstatechange"));
    });
  }
  supplyBrowser(t, peer);
  const calls = [];
  const leave = Promise.withResolvers();
  t.mock.method(globalThis, "fetch", async (path, init) => {
    calls.push({ path, init });
    if (path === "/api/ice") return Response.json({ iceServers: [] });
    if (path === "/api/channels") return Response.json({
      id: "channel-2", name: "投屏", password: "12345678", token: "owner", sessionDescription: answer,
    });
    if (path.endsWith("/leave")) return leave.promise;
    return Response.json({ ok: true });
  });

  const onEnd = t.mock.fn();
  const publication = await publishScreen(stream, { ...options, onEnd });
  t.after(() => {
    leave.resolve(Response.json({ ok: true }));
    return publication.stop();
  });
  return { peer, tracks, calls, publication, onEnd, leave, gathered, answer };
}

test("publish sends both track mids, stops capture immediately and confirms the server acknowledgement", async (t) => {
  const { peer, tracks, calls, publication, onEnd, leave, gathered, answer } = await startPublication(t);
  const directions = peer.addTransceiver.mock.calls.map(({ arguments: [, init] }) => init.direction);
  assert.deepEqual(directions, ["sendonly", "sendonly"]);
  assert.deepEqual(JSON.parse(calls[1].init.body), {
    sessionDescription: gathered, tracks: [{ mid: "v2", kind: "video" }, { mid: "a5", kind: "audio" }],
  });
  assert.deepEqual(peer.setRemoteDescription.mock.calls[0].arguments, [answer]);

  const closing = publication.stop();
  assert.equal(publication.stop(), closing);
  assert.equal(peer.close.mock.callCount(), 1);
  for (const track of tracks) assert.equal(track.stop.mock.callCount(), 1);
  assert.equal(onEnd.mock.callCount(), 0);
  leave.resolve(Response.json({ ok: true }));
  assert.equal(await closing, true);

  assert.deepEqual(calls.map(call => call.path),
    ["/api/ice", "/api/channels", "/api/channels/channel-2/ready", "/api/channels/channel-2/leave"]);
  assert.equal(calls[2].init.headers.Authorization, "Bearer owner");
  assert.equal(calls[3].init.headers.Authorization, "Bearer owner");
});

test("a failed leave after Chrome stops sharing reports an unconfirmed close without retrying", async (t) => {
  const { tracks, calls, publication, onEnd, leave } = await startPublication(t);
  tracks[0].dispatchEvent(new Event("ended"));
  assert.equal(onEnd.mock.callCount(), 1);
  leave.resolve(Response.json({ error: "通道服务暂时不可用。" }, { status: 503 }));
  assert.equal(await publication.stop(), false);
  assert.equal(calls.filter(call => call.path.endsWith("/leave")).length, 1);
  for (const track of tracks) assert.equal(track.stop.mock.callCount(), 1);
});

for (const [label, options, expected] of [
  ["custom name and exact password", { name: " 星图演示 ", password: " 会议42! " }, { name: "星图演示", password: " 会议42! " }],
  ["custom name alone", { name: "演示 B", password: "" }, { name: "演示 B" }],
  ["custom password alone", { name: "  ", password: "00123456" }, { password: "00123456" }],
]) {
  test(`channel creation sends ${label}`, async (t) => {
    const { calls } = await startPublication(t, options);
    const create = calls.find(call => call.path === "/api/channels");
    const { sessionDescription, tracks, ...settings } = JSON.parse(create.init.body);
    assert.deepEqual(settings, expected);
  });
}

test("an ICE-only peer can connect using a local SDP without toJSON", async (t) => {
  const { peer, publication, leave, calls } = await startPublication(t, {}, true);
  assert.equal(peer.iceConnectionState, "completed");
  assert.ok(calls.some(call => call.path.endsWith("/ready")));
  leave.resolve(Response.json({ ok: true }));
  assert.equal(await publication.stop(), true);
});

test("discovery cancels and times out with WebView 75's minimal AbortController contract", async (t) => {
  class LegacySignal extends EventTarget { aborted = false; }
  class LegacyController {
    signal = new LegacySignal();
    abort() {
      if (this.signal.aborted) return;
      this.signal.aborted = true;
      this.signal.dispatchEvent(new Event("abort"));
    }
  }
  for (const [key, value] of [["AbortController", LegacyController], ["AbortSignal", LegacySignal]]) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => Object.defineProperty(globalThis, key, original));
  }
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const controller = new LegacyController();
  const remove = t.mock.method(controller.signal, "removeEventListener");
  t.mock.method(globalThis, "fetch", async (path, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => reject(new Error("fetch aborted")));
  }));
  const cancelled = listRooms({ signal: controller.signal });
  controller.abort();
  await assert.rejects(cancelled, { name: "AbortError" });
  assert.equal(remove.mock.callCount(), 1);

  const timedOut = listRooms();
  t.mock.timers.tick(15_000);
  await assert.rejects(timedOut, /服务响应超时/);
});
