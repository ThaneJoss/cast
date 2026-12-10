import assert from "node:assert/strict";
import { createHmac, hash } from "node:crypto";
import { test } from "node:test";
import { Room } from "../src/server/room.js";
import { createApp, publisher, receiverAnswer } from "./sfu-fixture.js";

test("a room is discoverable only after publication, and the directory carries no viewing credential", async (t) => {
  const app = createApp(t);
  const room = await app.createRoom();
  assert.match(room.password, /^\d{8}$/);
  assert.equal(room.sessionDescription.type, "answer");
  assert.deepEqual((await app.request("channels")).body.channels, []);

  const path = "channels/" + room.id;
  const ready = await app.request(path + "/ready", { token: room.token, body: {} });
  assert.equal(ready.status, 200);
  const listing = await app.request("channels");
  assert.deepEqual(listing.body.channels, [{
    id: room.id, name: room.name, viewers: 0, maxViewers: 5,
  }]);

  const wrongPassword = room.password === "00000000" ? "00000001" : "00000000";
  const callsBefore = app.calls.length;
  const denied = await app.request(path + "/join", { body: { password: wrongPassword } });
  assert.equal(denied.status, 403);
  assert.equal(denied.body.code, "BAD_PASSWORD");
  assert.equal(denied.body.sessionDescription, undefined);
  assert.equal(app.calls.length, callsBefore);

  const joined = await app.request(path + "/join", { body: { password: room.password } });
  assert.equal(joined.status, 200);
  assert.equal(joined.body.sessionDescription.type, "offer");
  const token = joined.body.token;
  assert.notEqual(token, room.token);
  const answer = await app.request(path + "/answer", {
    token, body: { sessionDescription: receiverAnswer },
  });
  assert.equal(answer.status, 200);
  const heartbeat = await app.request(path + "/heartbeat", { token, body: {} });
  assert.equal(heartbeat.body.viewers, 1);

  const leave = await app.request(path + "/leave", { token: room.token, body: {} });
  assert.equal(leave.status, 200);
  assert.deepEqual(leave.body, { ok: true });
  assert.deepEqual((await app.request("channels")).body.channels, []);
  assert.equal((await app.request(path + "/heartbeat", { token, body: {} })).status, 404);
  assert.equal((await app.request(path + "/join", { body: { password: room.password } })).status, 404);
  assert.equal([...app.sessions.values()].flat().length, 0);
});

test("simultaneous viewers reserve at most five slots and a departed viewer frees a slot", async (t) => {
  const app = createApp(t);
  const room = await app.startRoom();
  const path = "channels/" + room.id;
  const join = () => app.request(path + "/join", { body: { password: room.password } });
  const joins = await Promise.all(Array.from({ length: 7 }, join));
  const viewers = joins.filter((res) => res.status === 200);
  assert.equal(viewers.length, 5);
  assert.equal(new Set(viewers.map((res) => res.body.token)).size, 5);
  const refused = joins.filter((res) => res.status !== 200);
  assert.ok(refused.every((res) => res.status === 409 && res.body.code === "CHANNEL_FULL"));

  await app.request(path + "/leave", { body: {}, token: viewers[0].body.token });
  assert.equal((await join()).status, 200);
  assert.equal((await join()).status, 409);
  await app.request(path + "/leave", { body: {}, token: room.token });
});

for (const closeFailure of [502, 504]) {
  test("a viewer leave does not free its media seat after SFU close returns " + closeFailure, async (t) => {
    let pendingSession;
    const app = createApp(t, { closeStatus: id => id === pendingSession ? closeFailure : undefined });
    const room = await app.startRoom();
    const path = "channels/" + room.id;
    const join = () => app.request(path + "/join", { body: { password: room.password } });
    const leave = token => app.request(path + "/leave", { body: {}, token });
    const viewers = [];
    for (let i = 0; i < 5; i++) {
      const viewer = await join();
      assert.equal(viewer.status, 200);
      viewers.push(viewer.body.token);
      if (i === 0) pendingSession = app.calls.findLast(call => call.action === "tracks/new").id;
    }

    assert.deepEqual(await leave(viewers[0]), { status: 200, body: { ok: true, mediaSeatReleased: false } });
    assert.ok(app.sessions.get(pendingSession).length > 0);
    const denied = await join();
    assert.equal(denied.status, 409);
    assert.equal(denied.body.code, "CHANNEL_FULL");

    assert.deepEqual(await leave(viewers[1]), { status: 200, body: { ok: true, mediaSeatReleased: true } });
    assert.equal((await join()).status, 200);
    assert.equal((await join()).body.code, "CHANNEL_FULL");
    assert.ok(app.sessions.get(pendingSession).length > 0);
  });
}

test("a failed subscription releases its reservation and existing viewers keep their slots", async (t) => {
  const app = createApp(t);
  const room = await app.startRoom();
  const path = "channels/" + room.id;
  const join = () => app.request(path + "/join", { body: { password: room.password } });
  app.failNextSubscription();
  const failure = await join();
  assert.equal(failure.status, 502);
  assert.equal(failure.body.token, undefined);
  for (let i = 0; i < 5; i++) assert.equal((await join()).status, 200);
  assert.equal((await join()).status, 409);
});

test("repeated wrong passwords are rate-limited before media sessions are allocated", async (t) => {
  const app = createApp(t);
  const room = await app.startRoom();
  const callsBefore = app.calls.length;
  const password = room.password === "11111111" ? "22222222" : "11111111";
  let last;
  for (let attempt = 0; attempt < 20; attempt++) {
    last = await app.request("channels/" + room.id + "/join", { body: { password } });
    if (last.status === 429) break;
    assert.equal(last.status, 403);
  }
  assert.equal(last.status, 429);
  assert.equal(last.body.code, "RATE_LIMITED");
  assert.equal(app.calls.length, callsBefore);
});

test("a publication can include shared audio in the same session as the screen", async (t) => {
  const app = createApp(t);
  const audio = ["m=audio 9 UDP/TLS/RTP/SAVPF 111", "c=IN IP4 0.0.0.0", "a=mid:1",
    "a=sendonly", "a=rtpmap:111 opus/48000/2", ""].join("\r\n");
  const offer = publisher.sessionDescription.sdp.replace("a=group:BUNDLE 0", "a=group:BUNDLE 0 1") + audio;
  const response = await app.request("channels", { body: {
    sessionDescription: { type: "offer", sdp: offer },
    tracks: [...publisher.tracks, { kind: "audio", mid: "1" }],
  } });
  assert.equal(response.status, 201);
  assert.deepEqual(app.calls.find((call) => call.action === "tracks/new").payload.tracks, [
    { location: "local", mid: "0", trackName: "screen" },
    { location: "local", mid: "1", trackName: "audio" },
  ]);
});

test("a silent sender disappears after its 60-second lease", { timeout: 75_000 }, async (t) => {
  const app = createApp(t);
  const room = await app.startRoom();
  const path = "channels/" + room.id;
  await new Promise((resolve) => setTimeout(resolve, 60_200));
  assert.deepEqual((await app.request("channels")).body.channels, []);
  assert.equal((await app.request(path + "/join", { body: { password: room.password } })).status, 404);
});

async function startConfiguredRoom(app, options) {
  const created = await app.request("channels", { body: { ...publisher, ...options } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const room = created.body;
  const ready = await app.request(`channels/${room.id}/ready`, { body: {}, token: room.token });
  assert.equal(ready.status, 200);
  return room;
}

function joinWithPassword(app, room, password) {
  return app.request(`channels/${room.id}/join`, { body: { password } });
}

test("channel name and password can independently be supplied or generated", async (t) => {
  const app = createApp(t);
  const nameOnly = await startConfiguredRoom(app, { name: "  工作室 👩‍💻  " });
  assert.equal(nameOnly.name, "工作室 👩‍💻");
  assert.match(nameOnly.password, /^\d{8}$/);
  assert.equal((await joinWithPassword(app, nameOnly, nameOnly.password)).status, 200);

  const passwordOnly = await startConfiguredRoom(app, { password: "246810" });
  assert.match(passwordOnly.name, /^投屏 \S+$/);
  assert.equal(passwordOnly.password, "246810");
  assert.equal((await joinWithPassword(app, passwordOnly, "246810")).status, 200);

  for (const name of ["", " \u3000 "]) {
    const generated = await startConfiguredRoom(app, { name, password: "" });
    assert.match(generated.name, /^投屏 \S+$/);
    assert.match(generated.password, /^\d{8}$/);
  }
});

test("custom names count Unicode code points and numeric codes allow 1 to 16 digits", async (t) => {
  const app = createApp(t);
  for (const [name, password] of [["🖥", "0"], ["🖥".repeat(32), "0123456789012345"]]) {
    const room = await startConfiguredRoom(app, { name, password });
    assert.equal(room.name, name);
    assert.equal(room.password, password);
    assert.equal((await joinWithPassword(app, room, password)).status, 200);
  }
});

for (const { field, code, invalid } of [
  {
    field: "name", code: "INVALID_NAME",
    invalid: [null, 123456, "\u200d\ufe0f", "🖥".repeat(33), "末尾换行\n", "\t", "\u0000名称",
      "方向\u202e覆盖", "方向\u2066隔离", "行\u2028分隔", "段\u2029分隔", "\ud800"],
  },
  {
    field: "password", code: "INVALID_PASSWORD",
    invalid: [null, 123456, ["123"], "9".repeat(17), "123abc", "１２３４５６", "١٢٣", " 123", "123 ", "12 3", "123\n", "　"],
  },
]) {
  test(`invalid custom ${field} is rejected before allocating an SFU session`, async (t) => {
    const app = createApp(t);
    for (const value of invalid) {
      const response = await app.request("channels", { body: { ...publisher, [field]: value } });
      assert.equal(response.status, 400, JSON.stringify(value));
      assert.equal(response.body.code, code);
    }
    assert.equal(app.calls.length, 0);
    assert.deepEqual((await app.request("channels")).body.channels, []);
  });
}

test("a room with a leading-zero code accepts only its exact string", async (t) => {
  const app = createApp(t);
  const password = "001234";
  const room = await startConfiguredRoom(app, { password });
  assert.equal(room.password, password);
  const callsBefore = app.calls.length;
  for (const altered of ["1234", 1234, "0001234", "００１２３４"]) {
    const response = await joinWithPassword(app, room, altered);
    assert.equal(response.status, 403);
    assert.equal(response.body.code, "BAD_PASSWORD");
  }
  assert.equal(app.calls.length, callsBefore);
  assert.equal((await joinWithPassword(app, room, password)).status, 200);
});

test("a room created before digit-only codes still authenticates its original passphrase", async () => {
  const id = "preexisting-room";
  const secret = "fixture-secret";
  const password = " Café🔑\uFFFD ";
  const storage = { put() {}, setAlarm() {} };
  const room = new Room({ storage }, { SFU_APP_SECRET: secret });
  const record = {
    id, passwordMac: createHmac("sha256", secret).update(`${id}|${password}`).digest(),
    attempts: {}, publisher: { expires: Date.now() + 60_000 }, directorySync: null, viewers: [], cleanup: [],
  };
  for (const altered of [password.trim(), password.normalize("NFD"), password.replace("\uFFFD", "\uD800")]) {
    await assert.rejects(room.checkPassword(record, altered, "viewer"), { status: 403, code: "BAD_PASSWORD" });
  }
  await room.checkPassword(record, password, "viewer");
});

test("two channels with the same name retain separate credentials and lifetimes", async (t) => {
  const app = createApp(t);
  const first = await startConfiguredRoom(app, { name: "会议室", password: "01" });
  const second = await startConfiguredRoom(app, { name: "会议室", password: "1" });
  assert.notEqual(first.id, second.id);
  assert.notEqual(first.token, second.token);
  const listings = (await app.request("channels")).body.channels;
  assert.deepEqual(new Set(listings.map(c => c.id)), new Set([first.id, second.id]));
  for (const entry of listings) {
    assert.deepEqual(entry, { id: entry.id, name: "会议室", viewers: 0, maxViewers: 5 });
  }

  const wrongRoom = await joinWithPassword(app, first, second.password);
  assert.equal(wrongRoom.status, 403);
  assert.equal(wrongRoom.body.code, "BAD_PASSWORD");
  const wrongToken = await app.request(`channels/${second.id}/leave`, { body: {}, token: first.token });
  assert.equal(wrongToken.status, 401);
  const leave = await app.request(`channels/${first.id}/leave`, { body: {}, token: first.token });
  assert.equal(leave.status, 200);
  assert.deepEqual((await app.request("channels")).body.channels.map(c => c.id), [second.id]);
  assert.equal((await joinWithPassword(app, second, second.password)).status, 200);
});

test("malformed custom password attempts consume the same join limit", async (t) => {
  const app = createApp(t);
  const room = await startConfiguredRoom(app, { password: "123456" });
  const callsBefore = app.calls.length;
  for (const malformed of [null, 123456, "12345x", "🔑".repeat(65), "123456 "]) {
    const denied = await joinWithPassword(app, room, malformed);
    assert.equal(denied.status, 403);
    assert.equal(denied.body.code, "BAD_PASSWORD");
  }
  const blocked = await joinWithPassword(app, room, room.password);
  assert.equal(blocked.status, 429);
  assert.equal(blocked.body.code, "RATE_LIMITED");
  assert.equal(app.calls.length, callsBefore);
});

const publicStun = [{ urls: ["stun:stun.cloudflare.com:3478"] }];

test("a publisher-selected room code authorizes direct viewing without contacting the TURN service", async t => {
  const turnCalls = [];
  const app = createApp(t, { turn: request => {
    turnCalls.push(new URL(request.url).pathname);
    return new Response(null, { status: 503 });
  } });
  const ice = await app.request("ice");
  assert.equal(ice.status, 200);
  assert.deepEqual(ice.body.iceServers, publicStun);

  const room = await startConfiguredRoom(app, { password: "0024" });
  const path = "channels/" + room.id;
  const joined = await joinWithPassword(app, room, "0024");
  assert.equal(joined.status, 200);
  assert.equal(joined.body.sessionDescription.type, "offer");
  assert.deepEqual(joined.body.iceServers, publicStun);
  const answered = await app.request(path + "/answer", {
    token: joined.body.token, body: { sessionDescription: receiverAnswer },
  });
  assert.equal(answered.status, 200);
  assert.equal((await app.request(path + "/leave", { token: joined.body.token, body: {} })).status, 200);
  assert.deepEqual(turnCalls, []);
});

test("configured TURN bindings do not change viewer admission or capacity", async t => {
  const app = createApp(t, { turn: () => assert.fail("unexpected TURN request") });
  const room = await app.startRoom();
  assert.equal((await joinWithPassword(app, room, "wrong password")).status, 403);
  app.failNextSubscription();
  assert.equal((await joinWithPassword(app, room, room.password)).status, 502);

  const viewers = [];
  for (let n = 1; n <= 5; n++) {
    const join = await joinWithPassword(app, room, room.password);
    assert.equal(join.status, 200);
    assert.deepEqual(join.body.iceServers, publicStun);
    viewers.push(join.body.token);
  }
  assert.equal((await joinWithPassword(app, room, room.password)).status, 409);
  assert.equal((await app.request(`channels/${room.id}/leave`, { token: viewers[0], body: {} })).status, 200);
  assert.equal((await app.request(`channels/${room.id}/leave`, { token: room.token, body: {} })).status, 200);
});

test("pre-upgrade grants are revoked on viewer and publisher departure, with durable retries", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const viewerToken = "00000000-0000-4000-8000-000000000001";
  const publisherToken = "00000000-0000-4000-8000-000000000002";
  const expires = Date.now() + 60_000;
  const firstGrant = { username: "first-fixture", expires };
  const secondGrant = { username: "second-fixture", expires };
  let record = {
    id: "preexisting-room", directorySync: null, cleanup: [],
    publisher: { key: hash("sha256", publisherToken), ready: true, expires, tracks: [] },
    viewers: [
      { key: hash("sha256", viewerToken), tracks: [], expires, turnGrant: firstGrant },
      { key: "other-viewer", tracks: [], expires, turnGrant: secondGrant },
    ],
  };
  let alarmAt;
  const storage = {
    get() { return structuredClone(record); },
    put(_, value) { record = structuredClone(value); },
    delete() { record = undefined; },
    setAlarm(time) { alarmAt = time; },
    deleteAlarm() { alarmAt = undefined; },
  };
  const env = {
    TURN_KEY_ID: "fixture-turn", TURN_KEY_SECRET: "fixture-turn-secret",
    DIRECTORY: { idFromName: name => name, get: () => ({ fetch: () => new Response() }) },
  };
  const requests = [];
  t.mock.method(globalThis, "fetch", (url, init) => {
    requests.push(new URL(url).pathname);
    assert.equal(init.method, "POST");
    assert.equal(init.headers.Authorization, "Bearer fixture-turn-secret");
    return new Response(null, { status: requests.length === 1 ? 503 : 204 });
  });

  const room = new Room({ storage }, env);
  async function leave(token) {
    const response = await room.fetch(new Request("https://room/preexisting-room/leave", {
      method: "POST", headers: { Authorization: "Bearer " + token }, body: "{}",
    }));
    assert.equal(response.status, 200);
    return response.json();
  }
  const firstRevoke = "/v1/turn/keys/fixture-turn/credentials/first-fixture/revoke";
  const secondRevoke = "/v1/turn/keys/fixture-turn/credentials/second-fixture/revoke";
  assert.deepEqual(await leave(viewerToken), { ok: true, mediaSeatReleased: true });
  assert.deepEqual(requests, [firstRevoke]);
  assert.equal(record.viewers.length, 1);
  assert.deepEqual(record.cleanup[0].turnGrant, firstGrant);

  assert.deepEqual(await leave(publisherToken), { ok: true });
  assert.deepEqual(requests, [firstRevoke, secondRevoke]);
  assert.equal(record.publisher, null);
  assert.equal(record.cleanup.length, 1);
  assert.equal(alarmAt, record.cleanup[0].nextTry);
  assert.ok(alarmAt > Date.now() && alarmAt < expires);

  t.mock.timers.tick(alarmAt - Date.now());
  await new Room({ storage }, env).alarm();
  assert.deepEqual(requests, [firstRevoke, secondRevoke, firstRevoke]);
  assert.equal(record, undefined);
  assert.equal(alarmAt, undefined);
});
