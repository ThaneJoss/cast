import { isAccessCode } from "../access-code.js";
import {
  LEASE_MS, MAX_VIEWERS, badRequest, digest, directoryStub, failure, json, publicError, rateLimited,
} from "./http.js";
import { answer, closeTracks, createSession, publish, subscribe, validatePublication } from "./sfu.js";
import { directIceServers, revokeViewerGrant } from "./turn.js";
import { fallbackDemand, fallbackFormat, noDemand, readSegment, SegmentBuffer } from "./segments.js";
import { checkPlayback, emitPlaybackLogs, playbackReport, recordPlayback, startPlaybackHealth } from "./playback.js";

const gone = () => failure(404, "CHANNEL_GONE", "这个通道已结束，请返回列表。");
const denied = () => failure(401, "INVALID_TOKEN", "连接已失效，请重新加入。");
const encoder = new TextEncoder();
const controlCharacters = /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Bidi_Control}]/u;
const FAST_RTC_MS = 1400;
const FAST_ANSWER_MS = 2500;
const PREWARM_MS = 6500;

export class Room {
  constructor(ctx, env) {
    this.storage = ctx.storage;
    this.env = env;
    this.pending = Promise.resolve();
    this.segments = new SegmentBuffer();
  }

  // Storage gates alone allow a second event through while an SFU request is
  // in flight. Serialize this small room's signalling and alarm mutations.
  run(operation) {
    const result = this.pending.then(operation);
    this.pending = result.catch(() => {});
    return result;
  }

  fetch(request) {
    const receivedAt = Date.now();
    const path = new URL(request.url).pathname;
    if (path.endsWith("/segment")) return this.segment(request).catch(publicError);
    if (path.endsWith("/demand")) return this.watchDemand(request, receivedAt).catch(publicError);
    return this.run(() => this.handle(request, receivedAt)).catch(publicError);
  }

  async watchDemand(request, receivedAt) {
    const key = await bearerKey(request);
    const body = await request.json();
    if (typeof body?.known !== "boolean" || Object.keys(body).length !== 1) throw badRequest();
    const { response, waiting } = await this.run(async () => {
      const room = await this.storage.get("room");
      if (!room?.publisher?.ready || room.publisher.expires <= Date.now()) throw gone();
      if (room.publisher.key !== key) throw denied();
      if (!room.fallbackMime) throw failure(409, "FALLBACK_UNAVAILABLE", "发送端没有启用兼容线路。");
      const value = fallbackDemand(room);
      const remaining = Math.min(receivedAt + 20_000, room.publisher.expires) - Date.now();
      // Reconnecting replaces the previous poll. No lease is renewed here.
      this.demandWaiter?.finish();
      if (value !== body.known || remaining <= 0 || request.signal.aborted) return { response: value };
      let resolve;
      const waiting = new Promise(done => { resolve = done; });
      const waiter = {
        room,
        update: committed => {
          waiter.room = committed;
          if (!committed.publisher || fallbackDemand(committed) !== body.known) waiter.finish();
        },
        finish: () => {
          if (this.demandWaiter !== waiter) return;
          this.demandWaiter = undefined;
          clearTimeout(timer);
          request.signal.removeEventListener("abort", waiter.finish);
          const latest = waiter.room;
          resolve(latest.publisher && latest.publisher.expires > Date.now() ? fallbackDemand(latest) : null);
        },
      };
      this.demandWaiter = waiter;
      const timer = setTimeout(waiter.finish, remaining);
      request.signal.addEventListener("abort", waiter.finish, { once: true });
      // A bare promise here would keep Room.run locked for the entire poll.
      return { waiting };
    });
    const value = waiting ? await waiting : response;
    if (value === null) throw gone();
    return json({ fallbackDemand: value });
  }

  async segment(request) {
    const key = await bearerKey(request);
    const writing = request.method === "POST";
    const authorize = async () => {
      const room = await this.storage.get("room");
      const now = Date.now();
      if (!room?.publisher?.ready || room.publisher.expires <= now) throw gone();
      if (writing) {
        if (room.publisher.key !== key) throw denied();
        if (!fallbackDemand(room, now)) throw noDemand();
      } else if (!room.viewers.some(v => v.key === key && v.fallback && v.expires > now)) {
        throw denied();
      }
    };
    if (!writing) return this.run(async () => {
      await authorize();
      return this.segments.read(new URL(request.url).searchParams.get("after"), key);
    });
    const upload = await this.run(async () => {
      await authorize();
      return this.segments.begin(request);
    });
    try {
      // A slow publisher must not block viewer leave, heartbeats, or expiry.
      const bytes = await readSegment(request, upload.signal);
      return await this.run(async () => {
        await authorize();
        this.segments.finish(upload, bytes);
        return json({ ok: true });
      });
    } finally {
      this.segments.release(upload);
    }
  }

  alarm() {
    return this.run(async () => {
      const room = await this.storage.get("room");
      if (!room) return;
      expireLeases(room, Date.now());
      await this.flush(room);
    });
  }

  async handle(request, receivedAt) {
    const [, id, action] = new URL(request.url).pathname.split("/");
    const body = await request.json();
    let room = await this.storage.get("room");
    if (action === "create") {
      if (room) throw failure(409, "ALREADY_EXISTS", "通道已经存在。");
      return this.create(id, body);
    }
    if (!room) throw gone();
    const fallbackJoin = action === "join" && body.supportsFallback === true && Boolean(room.fallbackMime);
    if (expireLeases(room, Date.now())) {
      if (fallbackJoin) await this.save(room);
      else await this.flush(room);
    }
    if (!room.publisher) throw gone();
    if (action === "join") return this.join(room, body.password, request.headers.get("X-Client-Key"),
      fallbackJoin, receivedAt, fallbackJoin && body.fastStart === true);

    const key = await bearerKey(request);
    const isPublisher = room.publisher.key === key;
    const participant = isPublisher ? room.publisher : room.viewers.find(viewer => viewer.key === key);
    if (!participant) throw denied();
    switch (action) {
      case "playback": {
        if (isPublisher) throw denied();
        const report = playbackReport(body);
        const changed = recordPlayback(room, participant, report, Date.now());
        const endPrewarm = participant.warmUntil && report.event === "first-frame" && (report.path ?? "webrtc") === "webrtc";
        if (endPrewarm) delete participant.warmUntil;
        if (changed || endPrewarm) await this.save(room);
        return json({ ok: true });
      }
      case "ready":
        if (!isPublisher) throw denied();
        participant.ready = true;
        participant.expires = Date.now() + LEASE_MS;
        room.directorySync = Date.now();
        await this.flush(room);
        return json({ viewers: room.viewers.length, fallbackDemand: fallbackDemand(room), ...(room.fallbackMime && { demandWatch: true }) });
      case "heartbeat":
        if (!participant.ready) throw failure(409, "NOT_READY", "请先完成媒体连接。");
        participant.expires = Date.now() + LEASE_MS;
        if (isPublisher) room.directorySync = Date.now();
        await this.flush(room);
        return json({ viewers: room.viewers.length, ...(isPublisher && { fallbackDemand: fallbackDemand(room) }) });
      case "fallback": {
        if (isPublisher) throw denied();
        if (!room.fallbackMime) throw failure(409, "FALLBACK_UNAVAILABLE", "发送端没有启用兼容线路。");
        if (Object.keys(body).some(key => key !== "reason" && key !== "step")) throw badRequest();
        const report = playbackReport({ event: "path-switch", path: "https", reason: "switch", ...body });
        participant.fallback = true;
        delete participant.warmUntil;
        participant.ready = true;
        participant.expires = Date.now() + LEASE_MS;
        recordPlayback(room, participant, report, Date.now());
        await this.save(room);
        return json({ ok: true, fallbackMime: room.fallbackMime });
      }
      case "answer": {
        if (isPublisher) throw denied();
        if (participant.fallback) throw failure(409, "FALLBACK_ACTIVE", "接收端已使用兼容线路。");
        if (!participant.sessionId) throw failure(409, "FALLBACK_REQUIRED", "请切换到兼容线路。");
        const description = body.sessionDescription;
        const answerKey = await digest(typeof description?.sdp === "string" ? description.sdp : "");
        if (participant.ready) {
          if (answerKey !== participant.answerKey || description?.type !== "answer") {
            throw failure(409, "ALREADY_ANSWERED", "媒体连接已经建立。");
          }
          return json({ ok: true });
        }
        // Renegotiation runs in this room's queue alongside HTTPS activation
        // and segment uploads. Do not give it a fresh nine-second deadline.
        let signal;
        if (participant.fastStart) {
          const left = participant.playbackHealth.startedAt + FAST_ANSWER_MS - Date.now();
          if (left <= 0) throw failure(503, "MEDIA_UNAVAILABLE", "实时线路协商超时，请使用兼容线路。");
          signal = AbortSignal.timeout(left);
        }
        try {
          await answer(this.env, participant.sessionId, description, participant.tracks, signal);
        } catch (error) {
          if (participant.supportsFallback) throw error;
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
      case "leave": {
        if (isPublisher) {
          endRoom(room);
          await this.flush(room);
          return json({ ok: true });
        }
        const cleanup = removeViewer(room, participant);
        await this.flush(room);
        // Acknowledging departure does not release a seat while its SFU
        // tracks are still in the cleanup outbox. TURN can be retried separately.
        return json({ ok: true, mediaSeatReleased: !cleanup || cleanup.mediaClosed === true });
      }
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
    const fallbackMime = fallbackFormat(body.fallbackMime, publication.tracks);
    const token = crypto.randomUUID();
    const now = Date.now();
    const room = {
      id, name, createdAt: now, viewers: [], ...(fallbackMime && { fallbackMime }),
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

  async join(room, password, client, canFallback, receivedAt, fastStart) {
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
      key: await digest(token), tracks: null, supportsFallback: canFallback,
      playbackHealth: startPlaybackHealth(receivedAt),
      expires: Date.now() + LEASE_MS, ready: false,
    };
    if (fastStart) {
      viewer.fastStart = true;
      viewer.warmUntil = Date.now() + PREWARM_MS;
      room.viewers.push(viewer);
      await this.save(room);
    }
    // The caller needs the seat token even if both SFU operations stall. One
    // deadline includes queue time, session allocation and track subscription.
    const remaining = Math.max(0, receivedAt + (fastStart ? FAST_RTC_MS : 6500) - Date.now());
    const signal = canFallback ? AbortSignal.timeout(remaining) : undefined;
    if (!canFallback || remaining > 0) {
      try {
        viewer.sessionId = await createSession(this.env, signal);
      } catch (error) {
        if (!canFallback) throw error;
      }
    }
    if (!fastStart) room.viewers.push(viewer);
    if (!fastStart || viewer.sessionId) await this.save(room);
    let sessionDescription = null;
    if (viewer.sessionId) {
      try {
        const allocation = await subscribe(this.env, viewer.sessionId, room.publisher.sessionId, room.publisher.tracks, signal);
        viewer.tracks = allocation.tracks;
        sessionDescription = allocation.sessionDescription;
      } catch (error) {
        if (!canFallback) {
          removeViewer(room, viewer);
          await this.flush(room);
          throw error;
        }
      }
    }
    if (room.publisher.expires <= Date.now()) {
      endRoom(room);
      await this.flush(room, { deferCleanup: canFallback });
      throw gone();
    }
    room.directorySync = Date.now();
    if (fastStart) await this.save(room);
    else await this.flush(room, { deferCleanup: canFallback });
    return json({
      token, diagnosticId: viewer.playbackHealth.seatId, sessionDescription, iceServers: directIceServers,
      ...(room.fallbackMime && { fallbackMime: room.fallbackMime }),
      ...(fastStart && { fastStart: true }),
    });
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
    checkPlayback(room, Date.now());
    if (!fallbackDemand(room)) this.segments.clear();
    if (!room.publisher && !room.cleanup.length && room.directorySync === null) {
      await Promise.all([this.storage.delete("room"), this.storage.deleteAlarm()]);
      emitPlaybackLogs(room);
      this.demandWaiter?.update(room);
      return;
    }
    const deadlines = room.viewers.map(viewer => viewer.expires);
    for (const viewer of room.viewers) {
      if (viewer.warmUntil > Date.now()) deadlines.push(viewer.warmUntil);
      else delete viewer.warmUntil;
      if (viewer.playbackHealth?.deadline != null) deadlines.push(viewer.playbackHealth.deadline);
    }
    if (room.publisher) deadlines.push(room.publisher.expires);
    if (room.directorySync !== null) deadlines.push(room.directorySync);
    deadlines.push(...room.cleanup.map(item => item.nextTry));
    const now = Date.now();
    const nextAlarm = Math.min(...deadlines.map(due => due > now ? due : now + 1000));
    await Promise.all([
      this.storage.put("room", room),
      this.storage.setAlarm(nextAlarm),
    ]);
    emitPlaybackLogs(room);
    this.demandWaiter?.update(room);
  }

  async flush(room, { deferCleanup = false } = {}) {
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
          ...(deferCleanup && { signal: AbortSignal.timeout(1500) }),
        });
        if (!response.ok) throw new Error("Directory unavailable");
        room.directorySync = null;
      } catch {
        room.directorySync = Date.now() + 3000;
      }
      changed = true;
    }
    // The saved alarm drains the outbox. A new fallback-capable viewer need
    // not wait for another seat's SFU close before it receives its own token.
    const due = deferCleanup ? [] : room.cleanup.filter(item => item.nextTry <= now);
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
  if (!participant.sessionId && !participant.turnGrant) return;
  const item = {
    sessionId: participant.sessionId, tracks: participant.tracks,
    turnGrant: participant.turnGrant ?? null,
    nextTry: Date.now(), failures: 0, viewer, ...(!participant.sessionId && { mediaClosed: true }),
  };
  room.cleanup.push(item);
  return item;
}

async function bearerKey(request) {
  const auth = /^Bearer ([a-f0-9-]{36})$/.exec(request.headers.get("Authorization") ?? "");
  if (!auth) throw denied();
  return digest(auth[1]);
}

function removeViewer(room, viewer) {
  const cleanup = enqueueClose(room, viewer, true);
  room.viewers.splice(room.viewers.indexOf(viewer), 1);
  room.directorySync = Date.now();
  return cleanup;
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
    checkPlayback(room, now);
    endRoom(room);
    return true;
  }
  const expired = room.viewers.filter(viewer => viewer.expires <= now);
  checkPlayback(room, now, expired);
  for (const viewer of expired) removeViewer(room, viewer);
  return expired.length > 0;
}
