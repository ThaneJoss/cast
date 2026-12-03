import assert from "node:assert/strict";
import { test } from "node:test";
import { Room } from "../src/server/room.js";
import { digest } from "../src/server/http.js";
import { startPlaybackHealth } from "../src/server/playback.js";

const start = 1_800_000_000_000;

// Exercise the real request, alarm and expiry paths with a clock we can
// advance. A fresh Room instance sees only structured-cloned durable state.
async function setup(t, { legacyEvents } = {}) {
  let now = start;
  t.mock.method(Date, "now", () => now);
  const logs = [];
  for (const level of ["info", "warn", "error"]) {
    t.mock.method(console, level, record => logs.push({ level, ...record }));
  }
  const token = crypto.randomUUID();
  const viewer = { key: await digest(token), ready: true, supportsFallback: true, expires: start + 60_000 };
  if (legacyEvents) viewer.playbackEvents = legacyEvents;
  else viewer.playbackHealth = startPlaybackHealth(start);
  let state;
  const storage = {
    get: async () => structuredClone(state),
    put: async (_, value) => { state = structuredClone(value); },
    delete: async () => { state = null; },
    setAlarm: async deadline => { storage.alarmAt = deadline; },
    deleteAlarm: async () => { storage.alarmAt = null; },
  };
  const env = { DIRECTORY: { idFromName: n => n, get: () => ({ fetch: async () => new Response() }) } };
  const restart = () => new Room({ storage }, env);
  await restart().save({ id: "private-room-id", name: "private-user-text", viewers: [viewer],
    fallbackMime: "video/webm;codecs=vp8", publisher: { key: "private-publisher-key", ready: true, expires: start + 90_000 },
    directorySync: null, attempts: {}, cleanup: [] });
  async function call(action, body = {}) {
    const response = await restart().fetch(new Request("https://room/test/" + action, {
      method: "POST", headers: { authorization: "Bearer " + token }, body: JSON.stringify(body),
    }));
    return response.status;
  }
  return { token, viewer, logs, storage, call, alarm: () => restart().alarm(), at: ms => { now = start + ms; },
    report: body => call("playback", body) };
}

test("an admitted viewer missing all reports raises one critical log and a later frame confirms recovery", async t => {
  const qa = await setup(t);
  assert.equal(qa.storage.alarmAt, start + 15_000);
  const admission = qa.logs[0];
  assert.deepEqual(admission, { level: "info", message: "viewer_experience", severity: "info", stage: "authorized",
    seatId: qa.viewer.playbackHealth.seatId, authorizedAt: start, elapsedMs: 0, path: "webrtc", step: "configure" });
  assert.notEqual(admission.seatId, qa.token);
  assert.notEqual(admission.seatId, startPlaybackHealth(start).seatId);
  qa.at(8_000);
  assert.equal(await qa.call("heartbeat"), 200);
  assert.equal(qa.storage.alarmAt, start + 15_000);
  qa.at(15_000);
  await qa.alarm();
  await qa.alarm();
  qa.at(19_000);
  assert.equal(await qa.call("heartbeat"), 200);
  const alarm = qa.logs.filter(log => log.level === "error");
  assert.equal(alarm.length, 1);
  assert.equal(alarm[0].severity, "critical");
  assert.equal(alarm[0].reason, "first_frame_unconfirmed");
  assert.equal(alarm[0].elapsedMs, 15_000);
  assert.equal(alarm[0].seatId, admission.seatId);
  assert.equal(await qa.report({ event: "first-frame", step: "play" }), 200);
  assert.equal(await qa.report({ event: "first-frame", step: "play" }), 200);
  assert.deepEqual(qa.logs.map(log => log.stage), ["authorized", "watchdog", "recovered"]);
  assert.equal(qa.logs.at(-1).elapsedMs, 19_000);
  assert.doesNotMatch(JSON.stringify(qa.logs), new RegExp([qa.token, qa.viewer.key, "private-"].join("|")));
});

test("a delayed alarm accounts for silence on the next frame request and on lease expiry", async t => {
  const qa = await setup(t);
  qa.at(16_100);
  await qa.report({ event: "first-frame", path: "webrtc" });
  assert.deepEqual(qa.logs.map(log => log.stage), ["authorized", "watchdog", "recovered"]);
  assert.equal(qa.logs[1].elapsedMs, 16_100);
  qa.at(95_000);
  await qa.alarm();
  assert.equal(qa.logs.filter(log => log.level === "error").length, 1);
});

test("a silent viewer whose lease expired while asleep is accounted for before removing its seat", async t => {
  const qa = await setup(t);
  qa.at(78_000);
  await qa.alarm();
  assert.equal((await qa.storage.get()).viewers.length, 0);
  assert.equal(qa.logs.at(-1).reason, "first_frame_unconfirmed");
  assert.equal(qa.logs.at(-1).elapsedMs, 78_000);
  await qa.alarm();
  assert.equal(qa.logs.filter(log => log.level === "error").length, 1);
});

test("time waiting for a user gesture is exempt until a click resumes supervision", async t => {
  const qa = await setup(t);
  qa.at(4_000);
  await qa.report({ event: "needs-play" });
  qa.at(22_000);
  await qa.alarm();
  assert.equal(qa.logs.some(log => log.level === "error"), false);
  await qa.report({ event: "play-requested" });
  assert.equal(qa.storage.alarmAt, start + 37_000);
  qa.at(23_000);
  await qa.report({ event: "needs-play" });
  qa.at(46_000);
  await qa.alarm();
  await qa.report({ event: "play-requested" });
  assert.equal(qa.logs.some(log => log.level === "error"), false);
  await qa.call("heartbeat");
  qa.at(61_000);
  await qa.alarm();
  assert.deepEqual(qa.logs.map(log => log.stage), ["authorized", "needs-play", "play-requested", "watchdog"]);
});

test("voluntary departure and normal render do not raise a critical log", async t => {
  const qa = await setup(t);
  qa.at(4_200);
  await qa.report({ event: "first-frame", decoded: true });
  await qa.report({ event: "first-frame", decoded: true });
  assert.equal(qa.logs.at(-1).stage, "first-frame");
  assert.equal(qa.logs.at(-1).elapsedMs, 4_200);
  await qa.call("leave");
  qa.at(72_000);
  await qa.alarm();
  assert.equal(qa.logs.length, 2);
});

test("retriable WebRTC, an authorized HTTPS switch, terminal decode and recovery have distinct severities", async t => {
  const qa = await setup(t);
  qa.at(2_000);
  await qa.report({ event: "failure", path: "webrtc", reason: "ice_failed", step: "connect" });
  assert.equal(await qa.call("fallback"), 200);
  await qa.report({ event: "path-switch", path: "https", reason: "switch" });
  // A delayed WebRTC event cannot confirm the replacement route's screen.
  await qa.report({ event: "first-frame", path: "webrtc" });
  qa.at(8_000);
  for (let i = 0; i < 2; i++) await qa.report({ event: "failure", path: "https", reason: "decode", step: "play" });
  qa.at(21_000);
  await qa.alarm();
  await qa.report({ event: "first-frame", path: "https" });
  assert.deepEqual(qa.logs.map(log => [log.level, log.stage, log.path]), [
    ["info", "authorized", "webrtc"], ["warn", "failure", "webrtc"], ["warn", "path-switch", "https"],
    ["error", "failure", "https"], ["info", "recovered", "https"],
  ]);
  assert.equal(qa.logs[3].reason, "decode");
});

test("legacy seats retain past first-frame reports and unknown admission time", async t => {
  const qa = await setup(t, { legacyEvents: ["first-frame"] });
  qa.at(32_000);
  await qa.alarm();
  await qa.report({ event: "first-frame" });
  for (const fields of [{ severity: "critical" }, { reason: "private-user-text" },
    { path: "private-path" }, { token: "private-key" }, { authorizedAt: 1 }, { sdp: "private-sdp" }]) {
    assert.equal(await qa.report({ event: "failure", ...fields }), 400);
  }
  await qa.report({ event: "transport", step: "connect", received: true });
  assert.equal(qa.logs.length, 1);
  assert.equal(qa.logs[0].elapsedMs, null);
  assert.equal(qa.logs[0].authorizedAt, null);
});

test("an explicit leave before the first frame cancels its pending deadline", async t => {
  const qa = await setup(t);
  qa.at(7_000);
  assert.equal(await qa.call("leave"), 200);
  qa.at(51_000);
  await qa.alarm();
  assert.deepEqual(qa.logs.map(log => log.stage), ["authorized"]);
});

test("only the selected fallback can report terminal media failures, and an autoplay prompt cannot imply a stall", async t => {
  const qa = await setup(t);
  const failed = { event: "failure", path: "https", reason: "stalled" };
  assert.equal(await qa.report(failed), 400);
  assert.equal(await qa.call("fallback"), 200);
  await qa.report({ event: "failure", path: "webrtc", step: "connect", reason: "no_candidates" });
  assert.equal(qa.logs.at(-1).path, "webrtc");
  assert.equal(qa.logs.at(-1).reason, "no_candidates");
  await qa.report({ event: "needs-play", path: "https" });
  qa.at(22_000);
  await qa.report(failed);
  await qa.alarm();
  assert.equal(qa.logs.some(log => log.level === "error"), false);
  await qa.report({ event: "play-requested", path: "https" });
  // A generic close event alone cannot assert the decoder actually failed.
  await qa.report({ event: "failure", path: "https" });
  assert.equal(qa.logs.at(-1).level, "warn");
  await qa.report(failed);
  assert.equal(qa.logs.at(-1).level, "error");
  assert.equal(qa.logs.at(-1).reason, "stalled");
});

for (const reason of ["fallback_setup_failed", "rtc_exhausted"]) {
  test("a fast client-reported " + reason + " is recorded once before the seat is released", async t => {
    const qa = await setup(t);
    qa.at(3_500);
    const report = { event: "unavailable", path: "webrtc", reason, step: "connect" };
    assert.equal(await qa.report(report), 200);
    assert.equal(await qa.report(report), 200);
    assert.equal(await qa.call("leave"), 200);
    qa.at(25_000);
    await qa.alarm();
    assert.deepEqual(qa.logs.map(log => log.stage), ["authorized", "unavailable"]);
    assert.deepEqual(qa.logs[1], { ...qa.logs[0], level: "error", severity: "critical", stage: "unavailable",
      source: "client", reportedPath: "webrtc", elapsedMs: 3_500, step: "connect", reason });
  });
}

test("a lost HTTPS activation reply retains both path observations and recovers only on the active picture", async t => {
  const qa = await setup(t);
  const failure = { event: "unavailable", path: "webrtc", reason: "fallback_setup_failed" };
  assert.equal(await qa.call("fallback"), 200);
  assert.equal(await qa.report({ ...failure, reason: "rtc_exhausted" }), 200);
  assert.equal(await qa.report(failure), 200);
  assert.equal(await qa.report(failure), 200);
  await qa.report({ event: "first-frame", path: "webrtc" });
  const critical = qa.logs.at(-1);
  assert.deepEqual([critical.level, critical.stage, critical.source, critical.path, critical.reportedPath],
    ["error", "unavailable", "client", "https", "webrtc"]);
  await qa.report({ event: "first-frame", path: "https" });
  await qa.report({ event: "first-frame", path: "https" });
  await qa.report(failure);
  assert.deepEqual(qa.logs.map(log => log.stage), ["authorized", "path-switch", "unavailable", "recovered"]);
});

test("a confirmed HTTPS picture supersedes a delayed failure of the old route", async t => {
  const qa = await setup(t);
  await qa.call("fallback");
  await qa.report({ event: "first-frame", path: "https" });
  await qa.report({ event: "unavailable", path: "webrtc", reason: "fallback_setup_failed" });
  for (const body of [
    { event: "unavailable", path: "https", reason: "fallback_setup_failed" },
    { event: "unavailable", path: "webrtc", reason: "decode" },
    { event: "failure", path: "webrtc", reason: "rtc_exhausted" },
    { event: "unavailable", path: "webrtc" },
  ]) assert.equal(await qa.report(body), 400);
  assert.deepEqual(qa.logs.map(log => log.stage), ["authorized", "path-switch", "recovered"]);
});

test("renewed pictures on the same path can confirm one recovery after a terminal loss", async t => {
  const qa = await setup(t);
  const picture = { event: "first-frame", path: "webrtc" };
  await qa.report(picture);
  await qa.report({ event: "unavailable", path: "webrtc", reason: "rtc_exhausted" });
  await qa.report(picture);
  await qa.report(picture);
  assert.deepEqual(qa.logs.map(log => log.stage), ["authorized", "first-frame", "unavailable", "recovered"]);
});

test("HTTPS decoder stall and resumption are bounded observations independent of first frame and terminal failure", async t => {
  const qa = await setup(t);
  const stalled = { event: "decoder-stalled", path: "https", reason: "stalled", step: "play" };
  const resumed = { event: "decoder-resumed", path: "https", step: "play" };
  assert.equal(await qa.report(stalled), 400);
  assert.equal(await qa.report(resumed), 400);
  await qa.call("fallback");
  for (const invalid of [{ ...stalled, path: "webrtc" }, { ...stalled, reason: "decode" }, { ...resumed, reason: "stalled" }]) {
    assert.equal(await qa.report(invalid), 400);
  }
  await qa.report(resumed); // No observed stall yet.
  for (const report of [stalled, stalled, resumed, resumed, stalled]) assert.equal(await qa.report(report), 200);
  assert.equal(qa.storage.alarmAt, start + 15_000);
  qa.at(15_000);
  await qa.alarm();
  await qa.report({ event: "first-frame", path: "https" });
  await qa.report({ event: "failure", path: "https", reason: "stalled" });
  assert.deepEqual(qa.logs.map(log => [log.level, log.stage]), [
    ["info", "authorized"], ["warn", "path-switch"], ["warn", "decoder-stalled"], ["info", "decoder-resumed"],
    ["error", "watchdog"], ["info", "recovered"], ["error", "failure"],
  ]);
});
