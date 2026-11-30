import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "./sfu-fixture.js";

test("only the admitted receiver can record finite playback states while its seat is active", async t => {
  const app = createApp(t);
  const room = await app.startRoom();
  const path = "channels/" + room.id;
  const joined = await app.request(path + "/join", { body: { password: room.password } });
  const token = joined.body.token;
  const body = { event: "first-frame", step: "play", received: true, decoded: true, candidate: "relay", relayProtocol: "tls" };
  const report = (token, body) => app.request(path + "/playback", { token, body });
  assert.equal((await report(undefined, body)).status, 401);
  assert.equal((await report(room.token, body)).status, 401);
  for (const invalid of [{}, { event: "anything" }, { ...body, sdp: "private" }, { ...body, received: "yes" }]) {
    assert.equal((await report(token, invalid)).status, 400);
  }
  assert.equal((await report(token, body)).status, 200);
  assert.equal((await report(token, body)).status, 200);
  assert.equal((await report(token, { event: "needs-play", step: "play" })).status, 200);
  assert.equal((await report(token, { event: "fullscreen", step: "play" })).status, 200);
  await app.request(path + "/leave", { token, body: {} });
  assert.equal((await report(token, body)).status, 401);
});
