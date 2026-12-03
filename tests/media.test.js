import assert from "node:assert/strict";
import { test } from "node:test";
import { listRooms, publishScreen, watchRoom } from "../src/client/media.js";

function supplyBrowser(t, peer, configured = () => {}) {
  const globals = {
    window: new EventTarget(),
    document: { visibilityState: "visible" },
    RTCPeerConnection: class { constructor(configuration) { configured(configuration); return peer; } },
    MediaStream: class {
      tracks = [];
      addTrack(track) { this.tracks.push(track); }
      getTracks() { return this.tracks; }
      getVideoTracks() { return this.tracks.filter(track => track.kind === "video"); }
    },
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
  assert.equal(peer.close.mock.callCount(), 0);
  allocation.resolve(Response.json({ token: "late-seat", sessionDescription: { type: "offer", sdp: "late" } }));
  await assert.rejects(viewing, { name: "AbortError" });

  assert.deepEqual(calls.map(call => call.path), ["/api/channels/channel-1/join", "/api/channels/channel-1/leave"]);
  assert.deepEqual(JSON.parse(calls[0].init.body), { password: "12345678" });
  assert.equal(calls[1].init.headers.Authorization, "Bearer late-seat");
  assert.equal(peer.setRemoteDescription.mock.callCount(), 0);
});

async function startPublication(t, options = {}, iceOnly = false) {
  const tracks = ["video", "audio"].map(kind => Object.assign(new EventTarget(), {
    kind, readyState: "live", stop: t.mock.fn(),
  }));
  const stream = { getVideoTracks: () => [tracks[0]], getAudioTracks: () => [tracks[1]], getTracks: () => tracks };
  const gathered = { type: "offer", sdp: "v=0\r\na=candidate:1 1 udp 1 192.0.2.1 5000 typ host\r\n" };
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
  ["custom name and a 16-digit access code", { name: " 星图演示 ", password: "0000123456789012" }, { name: "星图演示", password: "0000123456789012" }],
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

const hostCandidate = "a=candidate:1 1 udp 1 192.0.2.1 5000 typ host\r\n";
const relayCandidate = "a=candidate:2 1 udp 2 192.0.2.2 8000 typ relay\r\n";
const trialRelay = { urls: ["turns:turn.example:443?transport=tcp"], username: "temporary", credential: "secret" };

function setupReceiver(t, {
  iceServers, badOffer = false, dtlsState, relayDelay = 0, heartbeatError, noStats = false,
  rejectKeepalive = false, leaveResponse,
} = {}) {
  const gatherStarted = Promise.withResolvers();
  const track = Object.assign(new EventTarget(), { kind: "video", stop: t.mock.fn() });
  const transport = dtlsState && Object.assign(new EventTarget(), { state: dtlsState });
  const receiver = { transport };
  const configurations = [];
  const peer = Object.assign(new EventTarget(), {
    // This engine's aggregate state lags behind media that is already arriving.
    connectionState: "connecting", iceConnectionState: "connected", iceGatheringState: "complete",
    getReceivers: () => [receiver],
    getStats: async () => new Map([
      ["dtls", { type: "transport", selectedCandidatePairId: "pair" }],
      ["pair", { type: "candidate-pair", localCandidateId: "local" }],
      ["local", { type: "local-candidate", candidateType: "relay", relayProtocol: "tls", address: "private.example" }],
      ["video", { type: "inbound-rtp", mediaType: "video", bytesReceived: 123, framesDecoded: 1 }],
    ]),
    setRemoteDescription() {
      if (badOffer) throw new DOMException("Unsupported format", "InvalidAccessError");
      this.dispatchEvent(Object.assign(new Event("track"), { track, receiver }));
    },
    createAnswer: () => ({ type: "answer", sdp: "v=0\r\n" }),
    setLocalDescription(answer) {
      this.localDescription = { type: answer.type, sdp: answer.sdp + hostCandidate };
      if (relayDelay) {
        this.iceGatheringState = "gathering";
        setTimeout(() => {
          this.localDescription.sdp += relayCandidate;
          this.iceGatheringState = "complete";
          this.dispatchEvent(new Event("icegatheringstatechange"));
        }, relayDelay);
      }
      gatherStarted.resolve();
    },
    close: t.mock.fn(),
  });
  if (noStats) delete peer.getStats;
  supplyBrowser(t, peer, config => configurations.push(config));
  const calls = [];
  t.mock.method(globalThis, "fetch", async (path, init) => {
    const { headers, mode, keepalive } = init;
    calls.push({ operation: path.split("/").pop(), body: init.body && JSON.parse(init.body), headers, mode, keepalive });
    if (keepalive && rejectKeepalive) throw new TypeError("Failed to fetch");
    if (path.endsWith("/join")) return Response.json({
      token: "seat", sessionDescription: { type: "offer", sdp: "private offer" }, iceServers,
    });
    if (path === "/api/ice") return Response.json({ iceServers: [] });
    if (path.endsWith("/leave") && leaveResponse) {
      return new Promise((resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
        leaveResponse.then(resolve, reject);
      });
    }
    if (path.endsWith("/heartbeat") && heartbeatError) {
      return Response.json({ error: "状态已改变", code: heartbeatError.code }, { status: heartbeatError.status });
    }
    return Response.json({ ok: true });
  });
  return { calls, configurations, peer, gatherStarted, transport };
}

for (const [label, visible, rejectKeepalive, expectedAttempts] of [
  ["same-origin keepalive on pagehide", false, false, [true]],
  ["one ordinary fetch after a visible-page keepalive rejection", true, true, [true, false]],
  ["no unload retry after a hidden-page keepalive rejection", false, true, [true]],
]) {
  test(`viewer diagnostics and lease release use ${label}`, async (t) => {
    const { calls } = setupReceiver(t, { iceServers: [], rejectKeepalive });
    const session = await watchRoom("room", "012345");
    document.visibilityState = visible ? "visible" : "hidden";
    session.reportFirstFrame();
    await new Promise(setImmediate);
    if (!visible) window.dispatchEvent(new Event("pagehide"));
    assert.equal(await session.stop(), !rejectKeepalive || visible);
    for (const requests of [
      calls.filter(call => call.body?.event === "first-frame"),
      calls.filter(call => call.operation === "leave"),
    ]) {
      assert.deepEqual(requests.map(call => call.keepalive), expectedAttempts);
      for (const call of requests) {
        assert.equal(call.mode, "same-origin");
        assert.equal(call.headers.Authorization, "Bearer seat");
        assert.equal(call.headers["Content-Type"], "application/json");
      }
    }
  });
}

test("authorized TURN gathering includes a late relay and attaches video before signaling finishes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const iceServers = [trialRelay];
  const { calls, configurations, gatherStarted } = setupReceiver(t, { iceServers, relayDelay: 4_500 });
  const stages = [];
  let earlyStream;
  const pending = watchRoom("room", "012345", {
    onProgress: stage => stages.push(stage),
    onStream: stream => { earlyStream = stream; },
  });
  await gatherStarted.promise;
  await new Promise(setImmediate);
  assert.equal(earlyStream.getVideoTracks().length, 1);
  assert.deepEqual(configurations[0].iceServers, iceServers);
  assert.deepEqual(calls.map(call => call.operation), ["join"]);
  t.mock.timers.tick(3_000);
  await new Promise(setImmediate);
  assert.equal(calls.some(call => call.operation === "answer"), false);
  t.mock.timers.tick(1_500);
  const session = await pending;
  try {
    assert.equal(session.stream, earlyStream);
    assert.deepEqual(stages, ["authorizing", "negotiating", "gathering", "connecting", "waiting-video"]);
    assert.ok(calls.find(call => call.operation === "answer").body.sessionDescription.sdp.includes(relayCandidate));
    session.reportFirstFrame();
    session.reportFirstFrame();
    session.reportFullscreen();
    session.reportFullscreen();
    session.reportNeedsPlay();
    session.reportNeedsPlay();
    await new Promise(setImmediate);
    const reports = calls.filter(call => call.operation === "playback");
    assert.deepEqual(reports.map(call => call.body.event), ["transport", "first-frame", "fullscreen", "needs-play"]);
    assert.equal(reports[1].headers.Authorization, "Bearer seat");
    assert.deepEqual(reports[1].body, { event: "first-frame", step: "play", ice: "connected", connection: "connecting",
      candidate: "relay", relayProtocol: "tls", received: true, decoded: true });
  } finally {
    await session.stop();
  }
});

test("an incompatible offer returns a localized failure and releases the accepted seat", async (t) => {
  const { calls } = setupReceiver(t, { badOffer: true });
  await assert.rejects(watchRoom("room", "012345"), error => !error.code && /视频格式或连接描述/.test(error.message));
  await new Promise(setImmediate);
  assert.deepEqual(calls.map(call => call.operation), ["join", "ice", "playback", "leave"]);
  const failure = calls.find(call => call.operation === "playback").body;
  assert.equal(failure.event, "failure");
  assert.equal(failure.step, "offer");
});

test("an unreachable relay can fall back to a gathered direct route", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { calls, gatherStarted } = setupReceiver(t, { iceServers: [trialRelay], relayDelay: 60_000 });
  const watching = watchRoom("room", "012345");
  await gatherStarted.promise;
  await new Promise(setImmediate);
  t.mock.timers.tick(10_000);
  const session = await watching;
  assert.ok(calls.find(call => call.operation === "answer").body.sessionDescription.sdp.endsWith(hostCandidate));
  session.reportNoFrame();
  session.reportNoFrame();
  await new Promise(setImmediate);
  assert.equal(calls.filter(call => call.body?.event === "no-frame").length, 1);
  await session.stop();
});

test("failed DTLS overrides received RTP and becomes retryable once leave is acknowledged", async (t) => {
  const leave = Promise.withResolvers();
  const { calls } = setupReceiver(t, { iceServers: [], dtlsState: "failed", leaveResponse: leave.promise });
  let failure;
  let reporters;
  const watching = watchRoom("room", "012345", {
    onAuthorized: authorized => { reporters = authorized; },
    onStream: () => reporters.reportFirstFrame(),
  }).catch(error => { failure = error; });
  await new Promise(setImmediate);
  assert.equal(calls.at(-1).operation, "leave");
  assert.equal(failure, undefined);
  leave.resolve(Response.json({ ok: true }));
  await watching;
  assert.equal(failure.code, "MEDIA_TRANSPORT_FAILED");
  assert.match(failure.message, /媒体安全连接未能建立/);
  const reports = calls.filter(call => call.operation === "playback");
  assert.deepEqual(reports.map(call => call.body.event), ["first-frame", "failure"]);
  assert.equal(reports[1].body.step, "connect");
});

for (const outcome of ["confirmed", "unconfirmed", "cancelled"]) {
  test(`initial connection timeout with ${outcome} cleanup`, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const leave = Promise.withResolvers();
    const { calls } = setupReceiver(t, { iceServers: [], noStats: true, leaveResponse: leave.promise });
    const cancel = new AbortController();
    const onProgress = t.mock.fn();
    const watching = watchRoom("room", "1", { signal: cancel.signal, onProgress }).catch(error => error);
    await new Promise(setImmediate);
    t.mock.timers.tick(25_000);
    await new Promise(setImmediate);
    assert.equal(calls.at(-1).operation, "leave");
    assert.deepEqual(onProgress.mock.calls.at(-1).arguments, ["releasing", "正在结束上一次媒体连接…"]);
    if (outcome === "cancelled") cancel.abort();
    if (outcome === "unconfirmed") t.mock.timers.tick(15_000);
    if (outcome === "confirmed") {
      // SFU track closure and verification can legitimately take over 5 seconds.
      t.mock.timers.tick(13_000);
      await new Promise(setImmediate);
      leave.resolve(Response.json({ ok: true }));
    }
    const error = await watching;
    if (outcome === "cancelled") assert.equal(error.name, "AbortError");
    else {
      assert.match(error.message, /视频网络连接超时/);
      assert.equal(error.code, outcome === "confirmed" ? "MEDIA_TRANSPORT_FAILED" : undefined);
    }
    leave.resolve(Response.json({ ok: true }));
  });
}

for (const event of ["ice", "dtls", "disconnect", "track"]) {
  test(`a live viewer distinguishes ${event} failure when releasing its seat`, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { peer, transport, calls } = setupReceiver(t, { iceServers: [], dtlsState: "connected" });
    const onEnd = t.mock.fn();
    const session = await watchRoom("room", "1", { onEnd });
    if (event === "dtls") {
      transport.state = "failed";
      transport.dispatchEvent(new Event("statechange"));
    } else if (event === "track") session.stream.getVideoTracks()[0].dispatchEvent(new Event("ended"));
    else {
      peer.iceConnectionState = event === "ice" ? "failed" : "disconnected";
      peer.dispatchEvent(new Event("iceconnectionstatechange"));
      if (event === "disconnect") {
        t.mock.timers.tick(11_999);
        assert.equal(onEnd.mock.callCount(), 0);
        t.mock.timers.tick(1);
      }
    }
    assert.equal(onEnd.mock.callCount(), 1);
    assert.equal(onEnd.mock.calls[0].arguments[1], event === "track" ? "track_ended" : "media_transport_failed");
    assert.equal(await session.stop(), true);
    assert.equal(calls.filter(call => call.operation === "leave").length, 1);
  });
}

test("an authorized viewer can report real fullscreen and prove playback before transport state catches up", async (t) => {
  const { calls } = setupReceiver(t, { iceServers: [], noStats: true });
  let reporters;
  const session = await watchRoom("room", "012345", {
    onAuthorized: authorized => {
      reporters = authorized;
      assert.deepEqual(Object.keys(reporters).sort(), ["reportFirstFrame", "reportFullscreen", "reportNeedsPlay", "reportNoFrame"]);
      reporters.reportFullscreen();
    },
    onStream: () => reporters.reportFirstFrame(),
  });
  try {
    assert.equal(session.reportFirstFrame, reporters.reportFirstFrame);
    session.reportFirstFrame();
    await new Promise(setImmediate);
    const reports = calls.filter(call => call.operation === "playback").map(call => call.body);
    assert.deepEqual(reports.map(({ event, step }) => [event, step]), [
      ["fullscreen", "configure"], ["first-frame", "offer"], ["transport", "connect"],
    ]);
  } finally {
    await session.stop();
  }
});

for (const [status, code, reason] of [[404, "CHANNEL_GONE", "channel_closed"], [401, "INVALID_TOKEN", "seat_expired"]]) {
  test(`a heartbeat ${code} reports ${reason} to the viewer`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    setupReceiver(t, { iceServers: [], heartbeatError: { status, code } });
    const onEnd = t.mock.fn();
    const session = await watchRoom("room", "012345", { onEnd });
    t.mock.timers.tick(8_000);
    await new Promise(setImmediate);
    assert.equal(onEnd.mock.callCount(), 1);
    assert.equal(onEnd.mock.calls[0].arguments[1], reason);
    await session.stop();
  });
}
