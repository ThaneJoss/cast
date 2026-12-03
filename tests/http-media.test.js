import assert from "node:assert/strict";
import test from "node:test";
import { canPlaySegments, playSegments, publishSegments, recordingMime } from "../src/client/http-media.js";

const videoMime = "video/webm;codecs=vp8";
const soundMime = "video/webm;codecs=vp8,opus";
const stream = {
  getVideoTracks: () => [{ readyState: "live" }],
  getAudioTracks: () => [{ readyState: "live" }],
};
const tick = () => new Promise(setImmediate);

function browserGlobal(t, key, value) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, { configurable: true, value });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, key, previous);
    else delete globalThis[key];
  });
}

test("capabilities preserve a live shared audio track and accept only the supported WebM profiles", t => {
  class VideoOnly { static isTypeSupported(mime) { return mime === videoMime; } }
  browserGlobal(t, "MediaRecorder", VideoOnly);
  browserGlobal(t, "MediaSource", VideoOnly);
  assert.equal(recordingMime(stream), null);
  assert.equal(recordingMime({ ...stream, getAudioTracks: () => [] }), videoMime);
  assert.equal(recordingMime({ ...stream, getVideoTracks: () => [] }), null);
  assert.equal(canPlaySegments(videoMime), true);
  assert.equal(canPlaySegments(soundMime), false);
  assert.equal(canPlaySegments("video/mp4"), false);
});

test("slow uploads skip complete segments and cancelling the producer never stops shared tracks", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let recordings = 0;
  class Recorder {
    start(...args) {
      assert.equal(args.length, 0);
      this.state = "recording";
      this.index = ++recordings;
    }
    stop() {
      this.state = "inactive";
      this.ondataavailable({ data: new Blob(["segment-" + this.index]) });
      this.onstop();
    }
  }
  browserGlobal(t, "MediaRecorder", Recorder);
  const posted = [];
  let confirm;
  t.mock.method(globalThis, "fetch", async (url, { body, headers, signal }) => {
    assert.equal(url, "/room/segment");
    assert.deepEqual(headers, { Authorization: "Bearer sender", "Content-Type": "video/webm" });
    posted.push(await body.text());
    await new Promise(resolve => { confirm = resolve; signal.addEventListener("abort", resolve); });
    return new Response(null, { status: 204 });
  });
  const controller = new AbortController();
  const stop = publishSegments(stream, soundMime, { url: "/room", token: "sender", signal: controller.signal });
  t.after(stop);
  t.mock.timers.tick(1_400);
  await tick();
  t.mock.timers.tick(1_400);
  await tick();
  assert.deepEqual(posted, ["segment-1"]);
  assert.equal(recordings, 3);
  confirm();
  await tick();
  t.mock.timers.tick(1_400);
  await tick();
  assert.deepEqual(posted, ["segment-1", "segment-3"]);
  controller.abort();
  t.mock.timers.tick(20_000);
  await tick();
  assert.deepEqual(posted, ["segment-1", "segment-3"]);
  assert.equal(recordings, 4);
});

function player(t, serve) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1000 });
  const appended = [];
  let source;
  const buffer = Object.assign(new EventTarget(), {
    buffered: { length: 0 },
    appendBuffer(data) {
      appended.push(Array.from(new Uint8Array(data)));
      queueMicrotask(() => this.dispatchEvent(new Event("updateend")));
    },
  });
  class Source extends EventTarget {
    constructor() { super(); source = this; }
    addSourceBuffer(type) { assert.equal(type, soundMime); return buffer; }
  }
  browserGlobal(t, "MediaSource", Source);
  t.mock.method(URL, "createObjectURL", () => "blob:segment-fixture");
  const revoke = t.mock.method(URL, "revokeObjectURL", () => {});
  const video = Object.assign(new EventTarget(), {
    src: "", paused: false, readyState: 0, videoWidth: 0, currentTime: 0,
    getAttribute() { return this.src; }, removeAttribute() { this.src = ""; }, load() {},
  });
  const paths = [];
  t.mock.method(globalThis, "fetch", (path, { method, headers, signal }) => {
    assert.equal(method, "GET");
    assert.equal(headers.Authorization, "Bearer seat");
    paths.push(path);
    return serve(paths.length, signal);
  });
  const failures = [];
  const ended = t.mock.fn();
  const decoder = [];
  const controller = new AbortController();
  const stop = playSegments(video, { url: "/room", mime: soundMime, token: "seat", signal: controller.signal }, {
    onFailure: reason => failures.push(reason), onEnded: ended,
    onDecoderStall: () => decoder.push("stalled"), onDecoderResume: () => decoder.push("resumed"),
  });
  t.after(stop);
  source.dispatchEvent(new Event("sourceopen"));
  return { buffer, video, controller, paths, appended, failures, revoke, ended, decoder };
}

test("independent segments append serially in sequence with the opaque cursor; duplicates are ignored", async t => {
  const data = cursor => new Response(new Uint8Array([1, 2]), { headers: { "X-Cast-Cursor": cursor } });
  const p = player(t, i => i === 2 ? new Response(null, { status: 204 }) : data(i <= 3 ? "one" : "two"));
  await tick();
  assert.equal(p.buffer.mode, "sequence");
  assert.deepEqual(p.appended, [[1, 2]]);
  for (const ms of [800, 550, 800]) { t.mock.timers.tick(ms); await tick(); }
  assert.deepEqual(p.paths, ["/room/segment", ...Array(3).fill("/room/segment?after=one")]);
  assert.deepEqual(p.appended, [[1, 2], [1, 2]]);
  p.controller.abort();
  t.mock.timers.tick(60_000);
  await tick();
  assert.equal(p.paths.length, 4);
  assert.deepEqual(p.failures, []);
  assert.equal(p.video.src, "");
  assert.equal(p.revoke.mock.callCount(), 1);
});

test("empty responses cannot leave a receiver waiting indefinitely", async t => {
  const p = player(t, () => new Response(null, { status: 204 }));
  await tick();
  t.mock.timers.tick(18_000);
  await tick();
  assert.deepEqual(p.failures, ["startup_timeout"]);
});

test("a failed response while reading a segment is attributed to the HTTP path", async t => {
  const p = player(t, () => new Response(null, { status: 401 }));
  await tick();
  assert.deepEqual(p.failures, ["network"]);
  assert.deepEqual(p.appended, []);
});

test("a closed room ends compatible playback without reporting a transport failure", async t => {
  const p = player(t, () => Response.json({ code: "CHANNEL_GONE" }, { status: 404 }));
  await tick();
  t.mock.timers.tick(30_000);
  assert.equal(p.ended.mock.callCount(), 1);
  assert.deepEqual(p.failures, []);
  assert.equal(p.revoke.mock.callCount(), 1);
});

test("successive recordings align to the playable A/V end and can cross a residual boundary gap", async t => {
  const p = player(t, i => new Response(new Uint8Array([i]), { headers: { "X-Cast-Cursor": String(i) } }));
  await tick();
  p.buffer.buffered = { length: 1, start: () => 0, end: () => 1.407 };
  t.mock.timers.tick(800);
  await tick();
  assert.equal(p.buffer.timestampOffset, 1.407);
  Object.assign(p.video, {
    currentTime: 1.393, readyState: 2, paused: false,
    buffered: { length: 2, start: i => i === 0 ? 0 : 1.499, end: i => i === 0 ? 1.407 : 2.911 },
  });
  p.video.dispatchEvent(new Event("waiting"));
  assert.ok(p.video.currentTime >= 1.499 && p.video.currentTime <= 1.52);
  assert.deepEqual(p.failures, []);
});

test("a frozen decoder is woken once with buffered media ahead; only new frames and actual playback report recovery", async t => {
  const p = player(t, i => i === 1
    ? new Response(new Uint8Array([1]), { headers: { "X-Cast-Cursor": "one" } })
    : new Response(null, { status: 204 }));
  await tick();
  Object.assign(p.video, {
    currentTime: 9.586, readyState: 2, videoWidth: 640, webkitDecodedFrameCount: 123,
    buffered: { length: 1, start: () => 7.08, end: () => 12.77 },
  });
  t.mock.timers.tick(250);
  t.mock.timers.tick(750);
  assert.deepEqual(p.decoder, []);
  t.mock.timers.tick(250);
  assert.deepEqual(p.decoder, ["stalled"]);
  assert.ok(Math.abs(p.video.currentTime - 9.686) < 0.001);
  t.mock.timers.tick(2000);
  assert.deepEqual(p.decoder, ["stalled"]);
  p.video.currentTime += 0.1;
  t.mock.timers.tick(250);
  assert.deepEqual(p.decoder, ["stalled"]);
  p.video.currentTime += 0.1;
  p.video.webkitDecodedFrameCount++;
  t.mock.timers.tick(250);
  assert.deepEqual(p.decoder, ["stalled", "resumed"]);
  assert.deepEqual(p.failures, []);
});

test("buffered media may wait for a play gesture; decoding that stops after playback reports one stall", async t => {
  const p = player(t, i => i === 1
    ? new Response(new Uint8Array([1]), { headers: { "X-Cast-Cursor": "1" } })
    : new Response(null, { status: 204 }));
  p.video.paused = true;
  await tick();
  t.mock.timers.tick(45_000);
  await tick();
  assert.deepEqual(p.failures, []);
  Object.assign(p.video, { paused: false, currentTime: 0.3, readyState: 3, videoWidth: 640, webkitDecodedFrameCount: 2 });
  t.mock.timers.tick(1_000);
  await tick();
  t.mock.timers.tick(12_000);
  await tick();
  assert.deepEqual(p.failures, ["stalled"]);
  assert.equal(p.revoke.mock.callCount(), 1);
});
