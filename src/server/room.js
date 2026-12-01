import { isAccessCode } from "../access-code.js";
import {
  LEASE_MS, MAX_VIEWERS, digest, directoryStub, failure, json, publicError, rateLimited,
} from "./http.js";
import { answer, closeTracks, createSession, publish, subscribe, validatePublication } from "./sfu.js";
import { revokeViewerGrant, viewerIceServers } from "./turn.js";
import { playbackReport } from "./playback.js";

const gone = () => failure(404, "CHANNEL_GONE", "这个通道已结束，请返回列表。");
const denied = () => failure(401, "INVALID_TOKEN", "连接已失效，请重新加入。");
const encoder = new TextEncoder();
const controlCharacters = /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Bidi_Control}]/u;

export class Room {
  constructor(ctx, env) {
    this.storage = ctx.storage;
    this.env = env;
    this.pending = Promise.resolve();
  }

  // Storage gates alone allow a second event through while an SFU request is
  // in flight. Serialize this small room's signalling and alarm mutations.
  run(operation) {
    const result = this.pending.then(operation);
    this.pending = result.catch(() => {});
    return result;
  }

  fetch(request) {
    return this.run(() => this.handle(request)).catch(publicError);
  }

  alarm() {
    return this.run(async () => {
      const room = await this.storage.get("room");
      if (!room) return;
      expireLeases(room, Date.now());
      await this.flush(room);
    });
  }

  async handle(request) {
    const [, id, action] = new URL(request.url).pathname.split("/");
    const body = await request.json();
    let room = await this.storage.get("room");
    if (action === "create") {
      if (room) throw failure(409, "ALREADY_EXISTS", "通道已经存在。");
      return this.create(id, body);
    }
    if (!room) throw gone();
    if (expireLeases(room, Date.now())) await this.flush(room);
    if (!room.publisher) throw gone();
    if (action === "join") return this.join(room, body.password, request.headers.get("X-Client-Key"));

    const auth = /^Bearer ([a-f0-9-]{36})$/.exec(request.headers.get("Authorization") ?? "");
    if (!auth) throw denied();
    const key = await digest(auth[1]);
    const isPublisher = room.publisher.key === key;
    const participant = isPublisher ? room.publisher : room.viewers.find(viewer => viewer.key === key);
    if (!participant) throw denied();
    switch (action) {
      case "playback": {
        if (isPublisher) throw denied();
        const report = playbackReport(body);
        participant.playbackEvents ??= [];
        if (!participant.playbackEvents.includes(report.event)) {
          participant.playbackEvents.push(report.event);
          await this.save(room);
          console.info("viewer_playback", report);
        }
        return json({ ok: true });
      }
      case "ready":
        if (!isPublisher) throw denied();
        participant.ready = true;
        participant.expires = Date.now() + LEASE_MS;
        room.directorySync = Date.now();
        await this.flush(room);
        return json({ viewers: room.viewers.length });
      case "heartbeat":
        if (!participant.ready) throw failure(409, "NOT_READY", "请先完成媒体连接。");
        participant.expires = Date.now() + LEASE_MS;
        if (isPublisher) room.directorySync = Date.now();
        await this.flush(room);
        return json({ viewers: room.viewers.length });
      case "answer": {
        if (isPublisher) throw denied();
        const description = body.sessionDescription;
        const answerKey = await digest(typeof description?.sdp === "string" ? description.sdp : "");
        if (participant.ready) {
          if (answerKey !== participant.answerKey || description?.type !== "answer") {
            throw failure(409, "ALREADY_ANSWERED", "媒体连接已经建立。");
          }
          return json({ ok: true });
        }
        try {
          await answer(this.env, participant.sessionId, description, participant.tracks);
        } catch (error) {
          removeViewer(room, participant);
          await this.flush(room);
          throw error;
        }
        participant.ready = true;
        participant.answerKey = answerKey;
        participant.expires = Date.now() + LEASE_MS;
        await this.save(room);
        return json({ ok: true });
      }
      case "leave":
        if (isPublisher) endRoom(room);
        else removeViewer(room, participant);
        await this.flush(room);
        return json({ ok: true });
      default:
        throw gone();
    }
  }

  async create(id, body) {
    const name = channelName(id, body.name);
    const password = body.password === undefined || body.password === "" ? randomPassword() : body.password;
    if (!isAccessCode(password)) {
      throw failure(400, "INVALID_PASSWORD", "观看口令需为 1 至 16 位数字（0–9）。");
    }
    const publication = validatePublication(body.sessionDescription, body.tracks);
    const token = crypto.randomUUID();
    const now = Date.now();
    const room = {
      id, name, createdAt: now, viewers: [],
      publisher: { key: await digest(token), ready: false, expires: now + LEASE_MS, tracks: null },
      passwordMac: await this.signPassword(id, password),
      attempts: {}, cleanup: [], directorySync: null,
    };
    room.publisher.sessionId = await createSession(this.env);
    // A cold restart after a partially successful track batch must be able
    // to discover its assigned mids and close them.
    await this.save(room);
    try {
      const allocation = await publish(this.env, room.publisher.sessionId, publication);
      room.publisher.tracks = allocation.tracks;
      await this.save(room);
      return json({ id, name: room.name, password, token, sessionDescription: allocation.sessionDescription }, 201);
    } catch (error) {
      endRoom(room);
      await this.flush(room);
      throw error;
    }
  }

  async join(room, password, client) {
    if (!room.publisher.ready) throw gone();
    await this.checkPassword(room, password, client);
    // Until the SFU confirms a detached track is closed, it still occupies
    // its seat. This keeps a failed close from creating a sixth media stream.
    const closingSeats = room.cleanup.filter(item => item.viewer && !item.mediaClosed).length;
    if (room.viewers.length + closingSeats >= MAX_VIEWERS) {
      throw failure(409, "CHANNEL_FULL", "通道已满，最多支持五个接收端。");
    }
    const token = crypto.randomUUID();
    const viewer = {
      key: await digest(token), sessionId: await createSession(this.env), tracks: null,
      expires: Date.now() + LEASE_MS, ready: false,
    };
    room.viewers.push(viewer);
    await this.save(room);
    try {
      const allocation = await subscribe(this.env, viewer.sessionId, room.publisher.sessionId, room.publisher.tracks);
      viewer.tracks = allocation.tracks;
      const { iceServers, grant } = await viewerIceServers(this.env, room.id);
      viewer.turnGrant = grant;
      if (room.publisher.expires <= Date.now()) {
        endRoom(room);
        throw gone();
      }
      room.directorySync = Date.now();
      await this.flush(room);
      return json({ token, sessionDescription: allocation.sessionDescription, iceServers });
    } catch (error) {
      if (room.viewers.includes(viewer)) removeViewer(room, viewer);
      await this.flush(room);
      throw error;
    }
  }

  async signPassword(id, password) {
    const key = await crypto.subtle.importKey(
      "raw", encoder.encode(this.env.SFU_APP_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]
    );
    const bytes = encoder.encode(`${id}|${password}`);
    return crypto.subtle.sign("HMAC", key, bytes);
  }

  async checkPassword(room, password, client) {
    const now = Date.now();
    for (const [key, bucket] of Object.entries(room.attempts)) {
      if (bucket.expires <= now) delete room.attempts[key];
    }
    if (room.attempts[client]?.count >= 5 || room.attempts.total?.count >= 80) throw rateLimited();
    let matches = false;
    // Live rooms may still have a 64-code-point passphrase. Compare its original
    // MAC, rejecting lone surrogates before UTF-8 can replace them with U+FFFD.
    if (typeof password === "string" && password.length > 0 && password.length <= 128 && !controlCharacters.test(password)) {
      const actual = new Uint8Array(await this.signPassword(room.id, password));
      const expected = new Uint8Array(room.passwordMac);
      let difference = 0;
      for (let i = 0; i < actual.length; i++) difference |= actual[i] ^ expected[i];
      matches = difference === 0;
    }
    if (matches) return;
    for (const key of [client, "total"]) {
      const bucket = room.attempts[key] ?? { count: 0, expires: now + 60_000 };
      bucket.count += 1;
      room.attempts[key] = bucket;
    }
    await this.save(room);
    throw failure(403, "BAD_PASSWORD", "口令不正确，请向发送端确认。");
  }

  async save(room) {
    if (!room.publisher && !room.cleanup.length && room.directorySync === null) {
      await Promise.all([this.storage.delete("room"), this.storage.deleteAlarm()]);
      return;
    }
    const deadlines = room.viewers.map(viewer => viewer.expires);
    if (room.publisher) deadlines.push(room.publisher.expires);
    if (room.directorySync !== null) deadlines.push(room.directorySync);
    deadlines.push(...room.cleanup.map(item => item.nextTry));
    await Promise.all([
      this.storage.put("room", room),
      this.storage.setAlarm(Math.max(Date.now() + 1000, Math.min(...deadlines))),
    ]);
  }

  async flush(room) {
    // Save the outbox before network I/O so failed cleanup survives eviction.
    await this.save(room);
    const now = Date.now();
    let changed = false;
    if (room.directorySync !== null && room.directorySync <= now) {
      const entry = {
        id: room.id, name: room.name, createdAt: room.createdAt, viewers: room.viewers.length,
        expires: room.publisher?.ready ? room.publisher.expires : 0,
      };
      try {
        const response = await directoryStub(this.env).fetch("https://directory/record", {
          method: "POST", body: JSON.stringify(entry),
        });
        if (!response.ok) throw new Error("Directory unavailable");
        room.directorySync = null;
      } catch {
        room.directorySync = Date.now() + 3000;
      }
      changed = true;
    }
    const due = room.cleanup.filter(item => item.nextTry <= now);
    if (due.length) {
      await Promise.all(due.map(async item => {
        const [media, relay] = await Promise.allSettled([
          item.mediaClosed || closeTracks(this.env, item.sessionId, item.tracks),
          revokeViewerGrant(this.env, item.turnGrant),
        ]);
        item.mediaClosed = media.status === "fulfilled";
        if (relay.status === "fulfilled" && relay.value) item.turnGrant = null;
        item.closed = item.mediaClosed && !item.turnGrant;
        if (!item.closed) {
          item.failures++;
          item.nextTry = Date.now() + Math.min(300_000, 2000 * 2 ** Math.min(item.failures, 8));
        }
      }));
      room.cleanup = room.cleanup.filter(item => !item.closed);
      changed = true;
    }
    if (changed) await this.save(room);
  }
}

function channelName(id, input = "") {
  const invalid = () => failure(400, "INVALID_NAME", "通道名称最多 32 个字符，不能含有换行或不可见的控制字符。");
  if (typeof input !== "string" || controlCharacters.test(input)) throw invalid();
  // Join controls are needed by emoji sequences and several writing systems.
  if (/\p{Cf}/u.test(input.replace(/[\u200C\u200D]/g, ""))) throw invalid();
  const name = input.trim();
  if (!name) return `投屏 ${id.slice(0, 6).toUpperCase()}`;
  if ([...name].length > 32 || /^[\s\p{Default_Ignorable_Code_Point}]+$/u.test(name)) throw invalid();
  return name;
}

function randomPassword() {
  let password = "";
  while (password.length < 8) {
    const bytes = crypto.getRandomValues(new Uint8Array(8 - password.length));
    for (const byte of bytes) {
      if (byte < 250) password += byte % 10;
    }
  }
  return password;
}

function enqueueClose(room, participant, viewer) {
  room.cleanup.push({
    sessionId: participant.sessionId, tracks: participant.tracks,
    turnGrant: participant.turnGrant ?? null,
    nextTry: Date.now(), failures: 0, viewer,
  });
}

function removeViewer(room, viewer) {
  enqueueClose(room, viewer, true);
  room.viewers.splice(room.viewers.indexOf(viewer), 1);
  room.directorySync = Date.now();
}

function endRoom(room) {
  if (room.publisher) enqueueClose(room, room.publisher, false);
  for (const viewer of room.viewers) enqueueClose(room, viewer, true);
  room.publisher = null;
  room.viewers = [];
  room.attempts = {};
  room.passwordMac = null;
  room.directorySync = Date.now();
}

function expireLeases(room, now) {
  if (room.publisher && room.publisher.expires <= now) {
    endRoom(room);
    return true;
  }
  const expired = room.viewers.filter(viewer => viewer.expires <= now);
  for (const viewer of expired) removeViewer(room, viewer);
  return expired.length > 0;
}
