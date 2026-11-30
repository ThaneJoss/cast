import assert from "node:assert/strict";
import { test } from "node:test";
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

test("custom fields use Unicode code-point lengths at both bounds", async (t) => {
  const app = createApp(t);
  for (const [name, password] of [["🖥", "🔑".repeat(6)], ["🖥".repeat(32), "🔑".repeat(64)]]) {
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
    invalid: [null, 123456, [], "🔑".repeat(5), "🔑".repeat(65), " 　    ", "abcdef\n",
      "abc\u0000def", "abc\u2028def", "abc\u2029def", "abcde\udc00", "abcde\ud800"],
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

test("custom passwords preserve case, Unicode composition and surrounding spaces", async (t) => {
  const app = createApp(t);
  const password = " Café🔑 ";
  const room = await startConfiguredRoom(app, { password });
  assert.equal(room.password, password);
  const callsBefore = app.calls.length;
  for (const altered of [password.trim(), password.toLowerCase(), password.normalize("NFD")]) {
    const response = await joinWithPassword(app, room, altered);
    assert.equal(response.status, 403);
    assert.equal(response.body.code, "BAD_PASSWORD");
  }
  assert.equal(app.calls.length, callsBefore);
  assert.equal((await joinWithPassword(app, room, password)).status, 200);
});

test("two channels with the same name retain separate credentials and lifetimes", async (t) => {
  const app = createApp(t);
  const first = await startConfiguredRoom(app, { name: "会议室", password: "first🔑" });
  const second = await startConfiguredRoom(app, { name: "会议室", password: "second🔑" });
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
  const room = await startConfiguredRoom(app, { password: "测试密码🔐🔐" });
  const callsBefore = app.calls.length;
  for (const malformed of [null, 123456, "x", "🔑".repeat(65), "abcde\udc00"]) {
    const denied = await joinWithPassword(app, room, malformed);
    assert.equal(denied.status, 403);
    assert.equal(denied.body.code, "BAD_PASSWORD");
  }
  const blocked = await joinWithPassword(app, room, room.password);
  assert.equal(blocked.status, 429);
  assert.equal(blocked.body.code, "RATE_LIMITED");
  assert.equal(app.calls.length, callsBefore);
});
