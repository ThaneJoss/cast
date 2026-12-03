import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { prepareReceiverRoute } from "../src/client/receiver-route.js";

const servers = [{ urls: ["stun:stun.example:3478"] }];

function load(t) {
  const peers = [];
  class Peer {
    constructor(config) { this.config = config; peers.push(this); }
    createDataChannel() {}
    async createOffer() { return { type: "offer" }; }
    async setLocalDescription(description) { this.description = description; }
    close() { this.closed = true; }
  }
  const old = Object.getOwnPropertyDescriptor(globalThis, "RTCPeerConnection");
  Object.defineProperty(globalThis, "RTCPeerConnection", { configurable: true, value: Peer });
  t.after(() => {
    if (old) Object.defineProperty(globalThis, "RTCPeerConnection", old);
    else delete globalThis.RTCPeerConnection;
  });
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ iceServers: servers }));
  const route = prepareReceiverRoute();
  t.after(route.stop);
  return { peers, route, fetch };
}

test("receiver load probes without a seat and hands a fresh pooled peer to the matching SFU offer", async t => {
  const { peers, route, fetch } = load(t);
  await setImmediate();
  assert.deepEqual(fetch.mock.calls.map(call => call.arguments[0]), ["/api/ice"]);
  assert.deepEqual(peers[0].description, { type: "offer" });
  peers[0].onicecandidate({ candidate: { type: "host", candidate: "candidate:1 1 UDP 1 192.0.2.1 5000 typ host" } });
  peers[0].onicecandidate({ candidate: null });
  assert.equal(route.status(servers), "ready");
  assert.equal(peers[0].closed, true);
  const pc = route.take(servers);
  assert.equal(pc, peers[1]);
  assert.equal(pc.config.iceCandidatePoolSize, 1);
  assert.equal(pc.description, undefined);
  route.stop();
  assert.equal(pc.closed, undefined);
  assert.equal(route.take(servers), null);
});

test("only a completed empty gathering can select the no-candidate route", async t => {
  const { peers, route } = load(t);
  await setImmediate();
  assert.equal(route.status(servers), "unknown");
  peers[0].onicecandidate({ candidate: { candidate: "" } });
  assert.equal(route.status(servers), "unknown");
  assert.equal(peers.length, 1);
  peers[0].onicecandidate({ candidate: null });
  assert.equal(route.status(servers), "no-candidates");
  assert.equal(route.status([]), "unknown");
  assert.equal(route.take(servers), null);
});

test("changed ICE configuration discards the unused pool", async t => {
  const { peers, route } = load(t);
  await setImmediate();
  peers[0].onicecandidate({ candidate: { type: "srflx", candidate: "candidate:2 1 UDP 1 192.0.2.2 5001 typ srflx" } });
  assert.equal(route.take([]), null);
  assert.ok(peers.every(peer => peer.closed));
});
