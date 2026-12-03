import assert from "node:assert/strict";
import test from "node:test";
import { Room } from "../src/server/room.js";
import { closeTracks } from "../src/server/sfu.js";

const env = { SFU_APP_ID: "fixture", SFU_APP_SECRET: "fixture-secret" };
const tracks = [{ mid: "0" }, { mid: "1" }];
const timeout = new DOMException("SFU close timed out", "TimeoutError");

function mockSfu(t, replies) {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, { method }) => {
    requests.push([method, new URL(url).pathname]);
    const reply = replies[requests.length - 1];
    if (reply instanceof Error) throw reply;
    return reply;
  });
  return requests;
}

const close = ["PUT", "/v1/apps/fixture/sessions/fixture-session/tracks/close"];
const inspect = ["GET", "/v1/apps/fixture/sessions/fixture-session"];

test("a lost close response is resolved by an authoritative session read", async t => {
  for (const [label, put, get] of [
    ["timeout, one inactive target and one missing", timeout, Response.json({ tracks: [
      { mid: "0", status: "inactive" }, { mid: "2", status: "active" },
    ] })],
    ["truncated response, no remaining tracks", new Response("{"), Response.json({ tracks: [] })],
    ["upstream gateway timed out", new Response(null, { status: 504 }), Response.json({ tracks: [] })],
    ["unrecognized 410, session confirmed expired", new Response(null, { status: 410 }),
      Response.json({ errorCode: "session_error" }, { status: 410 })],
    ["incomplete acknowledgement, missing target confirmed", Response.json({ tracks: [{ mid: "0" }] }),
      Response.json({ tracks: [] })],
  ]) {
    await t.test(label, async t => {
      const requests = mockSfu(t, [put, get]);
      await closeTracks(env, "fixture-session", tracks);
      assert.deepEqual(requests, [close, inspect]);
    });
  }
});

test("unavailable or invalid session information cannot release a cleanup entry", async t => {
  for (const [label, get] of [
    ["target still active", Response.json({ tracks: [{ mid: "1", status: "active" }] })],
    ["missing tracks", Response.json({})],
    ["missing mid", Response.json({ tracks: [{ status: "inactive" }] })],
    ["unknown status", Response.json({ tracks: [{ mid: "0", status: "unknown" }] })],
    ["duplicate mids", Response.json({ tracks: [
      { mid: "2", status: "active" }, { mid: "2", status: "inactive" },
    ] })],
    ["transient network failure", timeout],
    ["unknown 410", Response.json({ errorCode: "other" }, { status: 410 })],
    ["unauthorized", new Response(null, { status: 403 })],
  ]) {
    await t.test(label, async t => {
      const requests = mockSfu(t, [timeout, get]);
      await assert.rejects(closeTracks(env, "fixture-session", tracks));
      assert.deepEqual(requests, [close, inspect]);
    });
  }
});

test("known close outcomes do not issue a status read", async t => {
  for (const [label, reply, succeeds] of [
    ["acknowledged", Response.json({ tracks }), true],
    ["known expired session", Response.json({ errorCode: "session_error" }, { status: 410 }), true],
    ["bad authorization", new Response(null, { status: 401 }), false],
    ["rate limited", new Response(null, { status: 429 }), false],
    ["service unavailable", new Response(null, { status: 503 }), false],
  ]) {
    await t.test(label, async t => {
      const requests = mockSfu(t, [reply]);
      const result = closeTracks(env, "fixture-session", tracks);
      if (succeeds) await result;
      else await assert.rejects(result);
      assert.deepEqual(requests, [close]);
    });
  }
});

test("partial allocations need at most two SFU calls per cleanup attempt", async t => {
  const requests = mockSfu(t, [
    Response.json({ tracks: [{ mid: "1", status: "active" }] }),
    timeout,
    Response.json({ tracks: [{ mid: "1", status: "inactive" }] }),
  ]);
  await assert.rejects(closeTracks(env, "fixture-session", null));
  assert.deepEqual(requests, [inspect, close]);
  await closeTracks(env, "fixture-session", null);
  assert.deepEqual(requests, [inspect, close, inspect]);
});

test("an ended room retries an uncertain cleanup until the SFU confirms closure", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  let record = {
    publisher: null, viewers: [], directorySync: null,
    cleanup: [{ sessionId: "fixture-session", tracks, viewer: true, failures: 0, nextTry: Date.now() }],
  };
  let alarmAt;
  const storage = {
    get: () => structuredClone(record),
    put(_, data) { record = structuredClone(data); },
    delete() { record = undefined; },
    setAlarm(at) { alarmAt = at; },
    deleteAlarm() { alarmAt = undefined; },
  };
  const requests = mockSfu(t, [
    timeout, Response.json({ tracks: [{ mid: "0", status: "active" }] }),
    timeout, Response.json({ tracks: [] }),
  ]);
  await new Room({ storage }, env).alarm();
  assert.equal(record.cleanup.length, 1);
  assert.ok(alarmAt > Date.now());
  t.mock.timers.tick(alarmAt - Date.now());
  await new Room({ storage }, env).alarm();
  assert.equal(record, undefined);
  assert.equal(alarmAt, undefined);
  assert.deepEqual(requests, [close, inspect, close, inspect]);
});
