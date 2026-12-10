import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { globSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { Miniflare, Response } from "miniflare";
import { unstable_readConfig } from "wrangler";

const config = unstable_readConfig({ config: fileURLToPath(new URL("../wrangler.jsonc", import.meta.url)) });

export const publisher = {
  sessionDescription: {
    type: "offer",
    sdp: [
      "v=0", "o=- 1 2 IN IP4 127.0.0.1", "s=-", "t=0 0", "a=group:BUNDLE 0",
      "m=video 9 UDP/TLS/RTP/SAVPF 96", "c=IN IP4 0.0.0.0",
      "a=mid:0", "a=sendonly", "a=rtpmap:96 VP8/90000", "",
    ].join("\r\n"),
  },
  tracks: [{ kind: "video", mid: "0" }],
};

export const receiverAnswer = {
  type: "answer",
  sdp: publisher.sessionDescription.sdp.replace("a=sendonly", "a=recvonly"),
};

// Simulate only Cloudflare's authenticated HTTP boundary. Routing, password checks,
// durable storage, viewer reservations and cleanup run in the real Workers runtime.
export function createApp(t, { turn, closeStatus } = {}) {
  const calls = [];
  const sessions = new Map();
  const fixtureErrors = [];
  let failSubscription = false;
  let failOperation;

  async function handleSfu(request) {
    const { hostname, pathname } = new URL(request.url);
    assert.equal(hostname, "rtc.live.cloudflare.com");
    if (pathname.startsWith("/v1/turn/")) {
      assert.ok(turn, "unexpected TURN request");
      assert.equal(request.method, "POST");
      assert.equal(request.headers.get("authorization"), "Bearer fixture-turn-secret");
      return turn(request);
    }
    const prefix = "/v1/apps/test-app/sessions/";
    assert.ok(pathname.startsWith(prefix), pathname);
    assert.equal(request.headers.get("authorization"), "Bearer test-secret");
    const [id, ...parts] = pathname.slice(prefix.length).split("/");
    const action = parts.join("/");
    const body = await request.text();
    const payload = body ? JSON.parse(body) : null;
    calls.push({ id, action, payload, method: request.method });
    if (failOperation && (id === "new" ? "sessions/new" : action) === failOperation) {
      failOperation = undefined;
      return Response.json({ errorCode: "internal_error" }, { status: 502 });
    }

    if (id === "new") {
      assert.equal(request.method, "POST");
      const sessionId = randomUUID().replaceAll("-", "");
      sessions.set(sessionId, []);
      return Response.json({ sessionId });
    }
    const tracks = sessions.get(id);
    assert.ok(tracks, "unknown session");
    if (request.method === "GET" && !action) {
      return Response.json({ tracks: tracks.map(track => ({ ...track, status: "active" })) });
    }
    if (action === "renegotiate") {
      assert.equal(request.method, "PUT");
      assert.deepEqual(payload.sessionDescription, receiverAnswer);
      return Response.json({});
    }
    if (action === "tracks/close") {
      assert.equal(request.method, "PUT");
      assert.equal(payload.force, true);
      const status = closeStatus?.(id);
      if (status) return Response.json({ errorCode: "internal_error" }, { status });
      const mids = payload.tracks.map((track) => track.mid);
      sessions.set(id, tracks.filter((track) => !mids.includes(track.mid)));
      return Response.json({ tracks: payload.tracks, requiresImmediateRenegotiation: false });
    }
    assert.equal(action, "tracks/new");
    assert.equal(request.method, "POST");
    const local = payload.tracks[0].location === "local";
    if (local) {
      assert.equal(payload.sessionDescription.type, "offer");
    } else {
      assert.equal(payload.sessionDescription, undefined);
      for (const track of payload.tracks) {
        assert.equal(track.location, "remote");
        const published = sessions.get(track.sessionId);
        assert.ok(published?.some((source) => source.trackName === track.trackName));
      }
      if (failSubscription) {
        failSubscription = false;
        return Response.json({ errorCode: "internal_error" }, { status: 502 });
      }
    }
    const resultTracks = payload.tracks.map((track, index) => ({
      ...track,
      mid: track.mid ?? String(index),
    }));
    sessions.set(id, resultTracks);
    return Response.json({
      tracks: resultTracks,
      sessionDescription: local ? receiverAnswer : publisher.sessionDescription,
      requiresImmediateRenegotiation: !local,
    });
  }

  const modulesRoot = fileURLToPath(new URL("../", import.meta.url));
  const mainModule = relative(modulesRoot, config.main).split(sep).join("/");
  const modules = {};
  for (const file of globSync(["src/*.js", "src/server/*.js"], { cwd: modulesRoot })) {
    modules[file.split(sep).join("/")] = { type: "esm", contents: readFileSync(join(modulesRoot, file), "utf8") };
  }
  const testEnv = { [config.assets.binding]: { type: "assets" } };
  for (const binding of config.durable_objects.bindings) {
    testEnv[binding.name] = {
      type: "durable-object", worker: binding.script_name ?? config.name, exportName: binding.class_name,
    };
  }
  if (turn) {
    testEnv.TURN_KEY_ID = { type: "text", value: "fixture-turn" };
    testEnv.TURN_KEY_SECRET = { type: "text", value: "fixture-turn-secret" };
  }
  const runtime = new Miniflare({
    cf: false,
    telemetry: { enabled: false },
    workers: [{
      config: {
        name: config.name,
        compatibilityDate: config.compatibility_date,
        compatibilityFlags: config.compatibility_flags,
        exports: config.exports,
        manifest: { mainModule, modulesRoot, modules },
        assets: {
          directory: fileURLToPath(new URL("../public", import.meta.url)),
          runWorkerFirst: config.assets.run_worker_first,
          hasUserWorker: true,
        },
        env: {
          ...testEnv,
          SFU_APP_ID: { type: "text", value: "test-app" },
          SFU_APP_SECRET: { type: "text", value: "test-secret" },
        },
      },
      dev: {
        outboundService: {
          type: "fetcher",
          handler: async (request) => {
            try {
              return await handleSfu(request);
            } catch (error) {
              fixtureErrors.push(error);
              return new Response("unexpected SFU request", { status: 500 });
            }
          },
        },
      },
    }],
  });
  t.after(async () => {
    await runtime.dispose();
    if (fixtureErrors.length) throw fixtureErrors[0];
  });

  async function request(path, { body, token } = {}) {
    const headers = { origin: "https://cast.example", "cf-connecting-ip": "192.0.2.1" };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (token) headers.authorization = "Bearer " + token;
    const response = await runtime.dispatchFetch("https://cast.example/api/" + path, {
      method: body === undefined ? "GET" : "POST",
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    assert.match(response.headers.get("content-type") ?? "", /application\/json/, text.slice(0, 500));
    return { status: response.status, body: JSON.parse(text) };
  }

  async function createRoom() {
    const response = await request("channels", { body: publisher });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    return response.body;
  }

  async function startRoom() {
    const room = await createRoom();
    const response = await request("channels/" + room.id + "/ready", { body: {}, token: room.token });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return room;
  }

  return {
    request, createRoom, startRoom, calls, sessions,
    raw: (path, init) => runtime.dispatchFetch("https://cast.example/api/" + path, init),
    failNextSfu(operation) { failOperation = operation; },
    failNextSubscription() { failSubscription = true; },
  };
}
