import assert from "node:assert/strict";
import { test } from "node:test";
import { listRooms, publishScreen, watchRoom } from "../src/client/media.js";
import { segmentMimes } from "../src/client/http-media.js";

function setGlobal(t, key, value) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, { configurable: true, value });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, key, previous);
    else delete globalThis[key];
  });
}

function supplyBrowser(t, peer, configured = () => {}) {
  const globals = {
    window: new EventTarget(),
    document: { visibilityState: "visible" },
    MediaSource: class { static isTypeSupported(mime) { return segmentMimes.includes(mime); } },
    RTCPeerConnection: class { constructor(configuration) { configured(configuration); return peer; } },
    MediaStream: class {
      tracks = [];
      addTrack(track) { this.tracks.push(track); }
      getTracks() { return this.tracks; }
      getVideoTracks() { return this.tracks.filter(track => track.kind === "video"); }
    },
  };
  for (const [key, value] of Object.entries(globals)) setGlobal(t, key, value);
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

async function startPublication(t, options = {}, iceOnly = false, fallbackDemand = [], demandWatch) {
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
    if (path.endsWith("/demand") && demandWatch) return demandWatch(init);
    if (path.endsWith("/ready") || path.endsWith("/heartbeat")) {
      return Response.json({ viewers: 1, fallbackDemand: fallbackDemand.shift(), demandWatch: demandWatch ? true : undefined });
    }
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
  rejectKeepalive = false, leaveResponse, fallbackMime, fallbackResponse, answerResponse, diagnosticId, unavailableAck, decoderStallAck, joinResponse,
  sessionDescription = { type: "offer", sdp: "private offer" },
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
    const body = init.body && JSON.parse(init.body);
    calls.push({ operation: path.split("/").pop(), body, headers, mode, keepalive });
    if (keepalive && rejectKeepalive) throw new TypeError("Failed to fetch");
    if (path.endsWith("/join")) return joinResponse ?? Response.json({
      token: "seat", sessionDescription, iceServers, fallbackMime, diagnosticId,
    });
    if (path.endsWith("/fallback")) return fallbackResponse ?? Response.json({ ok: true, fallbackMime });
    if (path.endsWith("/answer") && answerResponse) return answerResponse;
    if (path.endsWith("/playback") && body.event === "unavailable" && unavailableAck) return unavailableAck;
    if (path.endsWith("/playback") && body.event === "decoder-stalled" && decoderStallAck) return decoderStallAck;
    if (path === "/api/ice") return Response.json({ iceServers: [] });
    if (path.endsWith("/leave")) {
      if (!leaveResponse) return Response.json({ ok: true, mediaSeatReleased: true });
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
    assert.deepEqual(stages, ["authorizing", "negotiating", "gathering", "recovering", "connecting", "waiting-video"]);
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
    assert.deepEqual(reports[1].body, { event: "first-frame", path: "webrtc", step: "play", ice: "connected", connection: "connecting",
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

test("failed DTLS overrides received RTP and becomes retryable once the media seat is released", async (t) => {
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
  leave.resolve(Response.json({ ok: true, mediaSeatReleased: true }));
  await watching;
  assert.equal(failure.code, "MEDIA_TRANSPORT_FAILED");
  assert.match(failure.message, /媒体安全连接未能建立/);
  const reports = calls.filter(call => call.operation === "playback");
  assert.deepEqual(reports.map(call => call.body.event), ["first-frame", "failure"]);
  assert.equal(reports[1].body.step, "connect");
});

for (const outcome of ["confirmed", "still closing", "legacy acknowledgement", "invalid confirmation",
  "channel gone", "timeout", "cancelled"]) {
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
    if (outcome === "timeout") t.mock.timers.tick(15_000);
    if (outcome === "confirmed") {
      // SFU track closure and verification can legitimately take over 5 seconds.
      t.mock.timers.tick(13_000);
      await new Promise(setImmediate);
      leave.resolve(Response.json({ ok: true, mediaSeatReleased: true }));
    } else if (outcome === "still closing") {
      leave.resolve(Response.json({ ok: true, mediaSeatReleased: false }));
    } else if (outcome === "legacy acknowledgement") {
      leave.resolve(Response.json({ ok: true }));
    } else if (outcome === "invalid confirmation") {
      leave.resolve(Response.json({ ok: true, mediaSeatReleased: "true" }));
    } else if (outcome === "channel gone") {
      leave.resolve(Response.json({ code: "CHANNEL_GONE" }, { status: 404 }));
    }
    const error = await watching;
    if (outcome === "cancelled") assert.equal(error.name, "AbortError");
    else {
      assert.match(error.message, /视频网络连接超时/);
      assert.equal(error.code, outcome === "confirmed" ? "MEDIA_TRANSPORT_FAILED" : "MEDIA_SEAT_UNCONFIRMED");
    }
    leave.resolve(Response.json({ ok: true, mediaSeatReleased: true }));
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
      assert.deepEqual(Object.keys(reporters).sort(), [
        "reportDecoderStall", "reportFallbackFailure", "reportFirstFrame", "reportFullscreen",
        "reportNeedsPlay", "reportNoFrame", "reportPlayRequested", "stop",
      ]);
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

test("the publisher starts and stops HTTPS encoding from demand without stopping the shared tracks", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const recordings = [];
  setGlobal(t, "MediaRecorder", class {
    static isTypeSupported(mime) { return segmentMimes.includes(mime); }
    constructor(stream, { mimeType }) { this.mimeType = mimeType; }
    start() { this.state = "recording"; recordings.push(this); }
    stop() { this.state = "inactive"; this.onstop(); }
  });
  const { calls, tracks } = await startPublication(t, {}, false, [false, true, false]);
  assert.equal(JSON.parse(calls.find(c => c.path === "/api/channels").init.body).fallbackMime, segmentMimes[1]);
  assert.equal(recordings.length, 0);
  t.mock.timers.tick(4_000);
  await new Promise(setImmediate);
  assert.equal(recordings[0].mimeType, segmentMimes[1]);
  t.mock.timers.tick(4_000);
  await new Promise(setImmediate);
  assert.ok(recordings.every(rec => rec.state === "inactive"));
  const total = recordings.length;
  t.mock.timers.tick(4_000);
  await new Promise(setImmediate);
  assert.equal(recordings.length, total);
  assert.ok(tracks.every(track => track.stop.mock.callCount() === 0));
});

for (const failure of ["offer", "no-offer", "candidates", "SFU answer"]) {
  test(`an authorized ${failure} problem switches paths using the same seat`, async t => {
    const { calls, peer } = setupReceiver(t, {
      iceServers: [], fallbackMime: segmentMimes[1], badOffer: failure === "offer",
      sessionDescription: failure === "no-offer" ? null : undefined,
      answerResponse: failure === "SFU answer" ? Response.json({ error: "SFU unavailable" }, { status: 502 }) : undefined,
    });
    if (failure === "candidates") peer.setLocalDescription = answer => { peer.localDescription = answer; };
    const onFallback = t.mock.fn();
    const session = await watchRoom("room", "01", { onFallback });
    try {
      const [config] = onFallback.mock.calls[0].arguments;
      assert.equal(session.transport, "https");
      assert.equal(config.url, "/api/channels/room");
      assert.equal(config.token, "seat");
      assert.equal(config.mime, segmentMimes[1]);
      assert.equal(config.signal.aborted, false);
      assert.deepEqual(calls.filter(c => c.operation === "join").map(c => c.body), [{ password: "01", supportsFallback: true, fastStart: true }]);
      assert.deepEqual(calls.filter(c => c.operation === "fallback").map(c => c.headers.Authorization), ["Bearer seat"]);
      const switched = calls.find(c => c.operation === "fallback").body;
      assert.equal(switched.reason, onFallback.mock.calls[0].arguments[1]);
      assert.ok(["configure", "offer", "answer"].includes(switched.step));
      assert.equal(calls.filter(c => c.operation === "leave").length, 0);
      session.reportFirstFrame("webrtc"); // Stale SFU UI event.
      session.reportFirstFrame("https");
      session.reportFallbackFailure("decode");
    } finally {
      assert.equal(await session.stop(), true);
    }
    const reports = calls.filter(c => c.operation === "playback").map(c => c.body);
    assert.ok(reports.some(r => r.event === "path-switch" && r.path === "https"));
    assert.deepEqual(reports.filter(r => r.event === "first-frame").map(r => r.path), ["https"]);
    assert.ok(reports.some(r => r.event === "failure" && r.path === "https" && r.reason === "decode"));
    assert.equal(calls.at(-1).operation, "leave");
  });
}

test("the three-second fallback and five-second alert still run when playback needs a gesture", async t => {
  const advance = clickClock(t);
  const { calls, peer } = setupReceiver(t, { iceServers: [], fallbackMime: segmentMimes[0] });
  const onFallback = t.mock.fn();
  const session = await watchRoom("room", "1", { onFallback });
  try {
    session.reportNeedsPlay();
    advance(2999);
    assert.equal(onFallback.mock.callCount(), 0);
    advance(1);
    await new Promise(setImmediate);
    assert.equal(session.transport, "https");
    session.reportNeedsPlay("https");
    advance(1999);
    assert.ok(!calls.some(c => c.body?.event === "startup-timeout"));
    advance(1);
    await new Promise(setImmediate);
    assert.deepEqual(calls.filter(c => c.body?.event === "startup-timeout").map(c => c.body), [
      { event: "startup-timeout", path: "https", step: "play", reason: "needs_play" },
    ]);
    session.reportPlayRequested("https");
    session.reportFirstFrame("https");
    peer.connectionState = "failed";
    peer.dispatchEvent(new Event("connectionstatechange"));
    advance(8_000);
    await new Promise(setImmediate);
    assert.equal(onFallback.mock.callCount(), 1);
    assert.ok(calls.some(c => c.operation === "heartbeat" && c.headers.Authorization === "Bearer seat"));
    assert.equal(calls.filter(c => c.operation === "leave").length, 0);
  } finally {
    await session.stop();
  }
});

test("real frames cancel the initial deadline but sustained ICE loss can still switch a playing viewer", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { calls, peer } = setupReceiver(t, { iceServers: [], fallbackMime: segmentMimes[0] });
  const onFallback = t.mock.fn();
  const session = await watchRoom("room", "1", { onFallback });
  try {
    session.reportFirstFrame("webrtc");
    t.mock.timers.tick(8_000);
    await new Promise(setImmediate);
    assert.equal(session.transport, "webrtc");
    peer.iceConnectionState = "disconnected";
    peer.dispatchEvent(new Event("iceconnectionstatechange"));
    t.mock.timers.tick(5_000);
    await new Promise(setImmediate);
    session.reportFirstFrame("https");
    await new Promise(setImmediate);
    assert.deepEqual(calls.filter(c => c.body?.event === "first-frame").map(c => c.body.path), ["webrtc", "https"]);
    assert.equal(onFallback.mock.calls[0].arguments[1], "disconnected");
  } finally {
    await session.stop();
  }
});

for (const status of [401, 403, 404, 410]) {
  test(`an answer rejected with HTTP ${status} does not request HTTPS media`, async t => {
    const { calls } = setupReceiver(t, { iceServers: [], fallbackMime: segmentMimes[0],
      answerResponse: Response.json({ code: status < 404 ? "INVALID_TOKEN" : "CHANNEL_GONE", error: "席位已结束。" }, { status }) });
    const onFallback = t.mock.fn();
    await assert.rejects(watchRoom("room", "1", { onFallback }), { status });
    assert.equal(onFallback.mock.callCount(), 0);
    assert.equal(calls.filter(c => c.operation === "fallback").length, 0);
  });
}

test("a hanging answer cannot delay HTTPS or apply its late result after a switch", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const delayed = Promise.withResolvers();
  const { calls } = setupReceiver(t, { iceServers: [], fallbackMime: segmentMimes[0], answerResponse: delayed.promise });
  const onFallback = t.mock.fn(), onEnd = t.mock.fn();
  const watching = watchRoom("room", "1", { onFallback, onEnd });
  await new Promise(setImmediate);
  assert.equal(calls.at(-1).operation, "answer");
  t.mock.timers.tick(8_000);
  const session = await watching;
  try {
    assert.equal(session.transport, "https");
    delayed.resolve(Response.json({ error: "已切换线路。" }, { status: 409 }));
    await new Promise(setImmediate);
    assert.equal(onEnd.mock.callCount(), 0);
    assert.equal(calls.filter(c => c.operation === "fallback").length, 1);
  } finally {
    await session.stop();
  }
});

test("leaving during the fallback handshake releases the seat without attaching a late response", async t => {
  const delayed = Promise.withResolvers();
  const { calls } = setupReceiver(t, { iceServers: [], fallbackMime: segmentMimes[0],
    sessionDescription: null, fallbackResponse: delayed.promise });
  const cancel = new AbortController(), onFallback = t.mock.fn();
  const watching = watchRoom("room", "1", { signal: cancel.signal, onFallback });
  await new Promise(setImmediate);
  assert.ok(calls.some(c => c.operation === "fallback"));
  cancel.abort();
  await assert.rejects(watching, { name: "AbortError" });
  delayed.resolve(Response.json({ ok: true, fallbackMime: segmentMimes[0] }));
  await new Promise(setImmediate);
  assert.equal(onFallback.mock.callCount(), 0);
  assert.equal(calls.filter(c => c.body?.event === "unavailable").length, 0);
  assert.equal(calls.filter(c => c.operation === "leave").length, 1);
});

test("an older sender can still produce a real SFU frame at 4.9 seconds", async t => {
  const advance = clickClock(t);
  const { calls, peer } = setupReceiver(t, { iceServers: [], noStats: true });
  let reports;
  const progress = t.mock.fn();
  const watching = watchRoom("room", "1", {
    onAuthorized: value => { reports = value; }, onProgress: progress, onFallback: t.mock.fn(),
  });
  await new Promise(setImmediate);
  advance(4900);
  reports.reportFirstFrame("webrtc");
  advance(1000);
  await new Promise(setImmediate);
  assert.ok(progress.mock.calls.some(c => c.arguments[0] === "recovering"));
  assert.ok(!calls.some(c => c.body?.event === "startup-timeout" || c.operation === "leave"));
  peer.dispatchEvent(new Event("iceconnectionstatechange"));
  const session = await watching;
  await session.stop();
});

test("an independent diagnostic ID is available immediately after authorization and after leaving", async t => {
  const id = "6c226b25-b356-4953-a680-83bc44f8dc17";
  setupReceiver(t, { iceServers: [], diagnosticId: id });
  let reports;
  const session = await watchRoom("room", "1", { onAuthorized: value => { reports = value; } });
  assert.equal(reports.diagnosticId, id);
  assert.equal(session.diagnosticId, id);
  assert.equal(reports.stop, session.stop);
  assert.equal("token" in reports, false);
  await session.stop();
  assert.equal(reports.diagnosticId, id);
});

test("a new viewer keeps the existing SFU retry contract when the sender has no fallback format", async t => {
  const { calls } = setupReceiver(t, { iceServers: [], dtlsState: "failed" });
  const onFallback = t.mock.fn();
  await assert.rejects(watchRoom("room", "1", { onFallback }), { code: "MEDIA_TRANSPORT_FAILED" });
  assert.equal(calls.find(c => c.operation === "join").body.supportsFallback, true);
  assert.equal(onFallback.mock.callCount(), 0);
  assert.equal(calls.filter(c => c.operation === "fallback").length, 0);
  assert.equal(calls.filter(c => c.operation === "leave").length, 1);
});

for (const failure of ["fallback outage", "malformed fallback confirmation", "last ICE attempt"]) {
  test(`terminal ${failure} reports an unavailable seat before releasing it`, async t => {
    const lastAttempt = failure === "last ICE attempt";
    const ack = Promise.withResolvers();
    const { calls } = setupReceiver(t, lastAttempt
      ? { iceServers: [], dtlsState: "failed", unavailableAck: ack.promise }
      : { iceServers: [], sessionDescription: null, fallbackMime: segmentMimes[0], unavailableAck: ack.promise,
          fallbackResponse: failure === "fallback outage" ? Response.json({ error: "暂时不可用。" }, { status: 503 })
            : Response.json({ ok: true, fallbackMime: "unsupported" }) });
    const watching = watchRoom("room", "1", { lastAttempt, onFallback: t.mock.fn() }).catch(error => error);
    await new Promise(setImmediate);
    const terminal = calls.filter(c => c.body?.event === "unavailable");
    assert.equal(terminal.length, 1);
    assert.equal(terminal[0].body.path, "webrtc");
    assert.equal(terminal[0].body.reason, lastAttempt ? "rtc_exhausted" : "fallback_setup_failed");
    assert.equal(terminal[0].headers.Authorization, "Bearer seat");
    assert.equal(calls.filter(c => c.operation === "leave").length, 0);
    ack.resolve(Response.json({ ok: true }));
    assert.ok(await watching instanceof Error);
    await new Promise(setImmediate);
    assert.equal(calls.at(-1).operation, "leave");
  });
}

test("an expired fallback seat never posts terminal media diagnostics", async t => {
  const { calls } = setupReceiver(t, { iceServers: [], sessionDescription: null, fallbackMime: segmentMimes[0],
    fallbackResponse: Response.json({ code: "INVALID_TOKEN", error: "连接已失效。" }, { status: 401 }) });
  await assert.rejects(watchRoom("room", "1", { lastAttempt: true, onFallback: t.mock.fn() }), { status: 401 });
  await new Promise(setImmediate);
  assert.equal(calls.filter(c => c.body?.event === "unavailable").length, 0);
});

test("an early retry can await the original seat release while signaling is still pending", async t => {
  const answer = Promise.withResolvers(), leave = Promise.withResolvers();
  const { calls } = setupReceiver(t, { iceServers: [], answerResponse: answer.promise, leaveResponse: leave.promise });
  const cancel = new AbortController();
  let authorized;
  const watching = watchRoom("room", "1", { signal: cancel.signal, onAuthorized: value => { authorized = value; } });
  await new Promise(setImmediate);
  assert.equal(calls.at(-1).operation, "answer");
  let confirmed;
  const released = authorized.stop();
  assert.equal(authorized.stop(), released);
  released.then(value => { confirmed = value; });
  cancel.abort();
  await assert.rejects(watching, { name: "AbortError" });
  assert.equal(confirmed, undefined);
  assert.equal(calls.filter(c => c.operation === "leave").length, 1);
  leave.resolve(Response.json({ ok: true, mediaSeatReleased: true }));
  assert.equal(await released, true);
  answer.resolve(Response.json({ ok: true }));
  await new Promise(setImmediate);
  assert.equal(calls.at(-1).operation, "leave");
});

for (const finish of ["acknowledgement", "deadline", "leave"]) {
  test(`HTTPS decoder recovery is ordered and does not block playback or departure: ${finish}`, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const ack = Promise.withResolvers();
    const { calls } = setupReceiver(t, { iceServers: [], sessionDescription: null,
      fallbackMime: segmentMimes[0], decoderStallAck: ack.promise });
    const session = await watchRoom("room", "1", {
      onFallback() {},
      onAuthorized: reports => reports.reportDecoderStall(true), // Still on the WebRTC path.
    });
    const events = () => calls.filter(c => c.body?.event?.startsWith("decoder-")).map(c => c.body);
    session.reportDecoderStall(false);
    session.reportDecoderStall(true);
    session.reportDecoderStall(true);
    session.reportDecoderStall(false);
    session.reportDecoderStall(false);
    await new Promise(setImmediate);
    assert.deepEqual(events(), [{ event: "decoder-stalled", path: "https", step: "play", reason: "stalled" }]);
    if (finish === "leave") assert.equal(await session.stop(), true);
    if (finish === "acknowledgement") ack.resolve(Response.json({ ok: true }));
    else t.mock.timers.tick(600);
    await new Promise(setImmediate);
    const expected = finish === "leave" ? [] : [{ event: "decoder-resumed", path: "https", step: "play" }];
    assert.deepEqual(events().slice(1), expected);
    ack.resolve(Response.json({ ok: true }));
    await session.stop();
  });
}

// The monotonic clock can advance without executing callbacks when a tab is throttled.
function clickClock(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 10_000;
  t.mock.method(performance, "now", () => now);
  return (ms, runTimers = true) => {
    now += ms;
    if (runTimers) t.mock.timers.tick(ms);
  };
}

for (const outcome of ["accepted", "wrong code", "cancelled"]) {
  test(`slow admission holds the five-second alert until verified: ${outcome}`, async t => {
    const advance = clickClock(t);
    const join = Promise.withResolvers();
    const { calls, configurations } = setupReceiver(t, { iceServers: [], fallbackMime: segmentMimes[0], joinResponse: join.promise });
    const cancel = new AbortController(), onFallback = t.mock.fn();
    const watching = watchRoom("room", "1", { signal: cancel.signal, startedAt: performance.now(), onFallback });
    advance(5_200);
    await new Promise(setImmediate);
    assert.deepEqual(calls.map(c => c.operation), ["join"]);
    if (outcome === "cancelled") cancel.abort();
    join.resolve(outcome === "wrong code" ? Response.json({ error: "口令错误", code: "BAD_PASSWORD" }, { status: 403 })
      : Response.json({ token: "seat", sessionDescription: { type: "offer", sdp: "late" },
          fallbackMime: segmentMimes[0], iceServers: [], fastStart: true }));
    if (outcome === "accepted") {
      // The fixture echoes the advertised MIME type on /fallback.
      const session = await watching;
      assert.equal(session.transport, "https");
      assert.equal(onFallback.mock.callCount(), 1);
      assert.equal(configurations.length, 0);
      session.reportFirstFrame();
      await new Promise(setImmediate);
      const reports = calls.filter(c => c.operation === "playback").map(c => c.body);
      assert.equal(reports.filter(r => r.event === "startup-timeout").length, 1);
      assert.equal(reports.find(r => r.event === "startup-timeout").step, "configure");
      assert.ok(reports.findIndex(r => r.event === "startup-timeout") < reports.findIndex(r => r.event === "first-frame"));
      await session.stop();
    } else {
      await assert.rejects(watching, outcome === "cancelled" ? { name: "AbortError" } : { code: "BAD_PASSWORD" });
      assert.equal(calls.filter(c => c.operation === "playback").length, 0);
      assert.equal(onFallback.mock.callCount(), 0);
    }
  });
}

test("a delayed JavaScript timer still records a frame presented after the five-second click deadline", async t => {
  const advance = clickClock(t);
  const { calls } = setupReceiver(t, { iceServers: [] });
  const session = await watchRoom("room", "1");
  advance(5_010, false);
  session.reportFirstFrame();
  await new Promise(setImmediate);
  assert.deepEqual(calls.filter(c => ["first-frame", "startup-timeout"].includes(c.body?.event)).map(c => c.body.event),
    ["startup-timeout", "first-frame"]);
  await session.stop();
});

for (const firstAttemptMs of [1_000, 5_100]) {
  test(`a safe SFU retry shares its click's deadline after ${firstAttemptMs} ms`, async t => {
    const advance = clickClock(t);
    const { calls, peer } = setupReceiver(t, { iceServers: [] });
    const options = { startedAt: performance.now(), signal: new AbortController().signal, onFallback() {} };
    const original = await watchRoom("room", "1", options);
    advance(firstAttemptMs);
    peer.iceConnectionState = "failed";
    peer.dispatchEvent(new Event("iceconnectionstatechange"));
    assert.equal(await original.stop(), true);
    assert.equal(calls.filter(c => c.operation === "leave").length, 1);
    peer.iceConnectionState = "connected";
    const retry = await watchRoom("room", "1", { ...options, lastAttempt: true });
    if (firstAttemptMs < 5_000) advance(4_900 - firstAttemptMs);
    retry.reportFirstFrame();
    advance(500);
    await new Promise(setImmediate);
    assert.equal(calls.filter(c => c.body?.event === "startup-timeout").length, firstAttemptMs >= 5_000 ? 1 : 0);
    assert.equal(calls.filter(c => c.body?.event === "first-frame").length, 1);
    await retry.stop();
  });
}

for (const status of ["no-candidates", "unsupported", "ready", "unknown"]) {
  test(`the ICE preflight result ${status} selects the appropriate first route`, async t => {
    const servers = [{ urls: "stun:stun.example:3478" }];
    const { peer, configurations } = setupReceiver(t, { iceServers: servers, fallbackMime: segmentMimes[0] });
    const probe = { status: t.mock.fn(() => status), take: t.mock.fn(() => status === "ready" ? peer : null) };
    const session = await watchRoom("room", "1", { routeProbe: probe, onFallback() {} });
    assert.deepEqual(probe.status.mock.calls[0].arguments[0], servers);
    if (status === "no-candidates" || status === "unsupported") {
      assert.equal(session.transport, "https");
      assert.equal(probe.take.mock.callCount(), 0);
      assert.equal(configurations.length, 0);
    } else {
      assert.equal(session.transport, "webrtc");
      assert.deepEqual(probe.take.mock.calls[0].arguments[0], servers);
      assert.equal(configurations.length, status === "ready" ? 0 : 1);
    }
    await session.stop();
  });
}

test("one authorized demand watch can prewarm a publisher while its ordinary heartbeats continue", async t => {
  const advance = clickClock(t);
  const status = [];
  setGlobal(t, "MediaRecorder", class {
    static isTypeSupported() { return true; }
    start() { this.state = "recording"; status.push(true); }
    stop() { this.state = "inactive"; status.push(false); }
  });
  const requests = [];
  const watch = init => {
    const reply = Promise.withResolvers();
    requests.push({ init, reply });
    return reply.promise;
  };
  const { calls, publication, leave } = await startPublication(t, {}, false, [false, false, false], watch);
  assert.equal(requests.length, 1);
  const [initial] = requests;
  assert.equal(initial.init.headers.Authorization, "Bearer owner");
  assert.deepEqual(JSON.parse(initial.init.body), { known: false });
  advance(16_000);
  await new Promise(setImmediate);
  assert.equal(initial.init.signal.aborted, false);
  assert.ok(calls.some(c => c.path.endsWith("/heartbeat")));
  assert.equal(requests.length, 1);
  initial.reply.resolve(Response.json({ fallbackDemand: true }));
  await new Promise(setImmediate);
  assert.deepEqual(status, [true]);
  advance(1);
  await new Promise(setImmediate);
  assert.equal(requests.length, 2);
  assert.deepEqual(JSON.parse(requests[1].init.body), { known: true });
  const stopped = publication.stop();
  assert.equal(requests[1].init.signal.aborted, true);
  requests[1].reply.resolve(Response.json({ fallbackDemand: true }));
  leave.resolve(Response.json({ ok: true }));
  assert.equal(await stopped, true);
  advance(1_000);
  await new Promise(setImmediate);
  assert.equal(requests.length, 2);
});
