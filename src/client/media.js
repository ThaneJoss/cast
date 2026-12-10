import { canPlaySegments, publishSegments, recordingMime, segmentMimes } from "./http-media.js";
import { FALLBACK_AFTER_MS, FIRST_FRAME_DEADLINE_MS } from "../startup-timing.js";

const apiRoot = "/api/channels";
const abortError = () => new DOMException("操作已取消", "AbortError");
const startupByView = new WeakMap();

async function request(path, { body, token, signal, keepalive = false, timeoutMs = 15_000 } = {}) {
  if (signal?.aborted) throw signal.reason ?? abortError();
  // Android WebView 75 supports AbortController but lacks AbortSignal.any and timeout.
  const controller = new AbortController();
  const cancel = () => controller.abort();
  signal?.addEventListener("abort", cancel);
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    cancel();
  }, timeoutMs);
  let response;
  let data;
  try {
    const init = {
      method: body === undefined ? "GET" : "POST",
      headers: {
        ...(body !== undefined && { "Content-Type": "application/json" }),
        ...(token && { Authorization: `Bearer ${token}` }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      // Chromium 75 rejects keepalive JSON with the default CORS mode, even on this origin.
      mode: "same-origin",
      cache: "no-store",
      keepalive,
      signal: controller.signal,
    };
    response = await fetch(path, init).catch(error => {
      if (!keepalive || controller.signal.aborted || document.visibilityState !== "visible") throw error;
      return fetch(path, { ...init, keepalive: false });
    });
    data = await response.json().catch(() => null);
  } catch {
    if (!controller.signal.aborted) throw new Error("无法连接投屏服务，请检查网络。");
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", cancel);
  }
  if (signal?.aborted) throw signal.reason ?? abortError();
  if (timedOut) throw new Error("服务响应超时，请重试。");
  if (!response.ok || !data) {
    const error = new Error(data?.error || "投屏服务暂时不可用，请重试。");
    error.status = response.status;
    error.code = data?.code;
    throw error;
  }
  return data;
}

export async function listRooms({ signal } = {}) {
  return (await request(apiRoot, { signal })).channels;
}

export async function captureScreen({ audio = false } = {}) {
  if (!navigator.mediaDevices?.getDisplayMedia) {
    throw new Error("请用 Windows 版 Chrome 通过 HTTPS 打开此页，再共享屏幕。");
  }
  try {
    // The native chooser must open within the original click, before any network call.
    return await navigator.mediaDevices.getDisplayMedia({
      video: {
        width: { ideal: 1920, max: 1920 },
        height: { ideal: 1080, max: 1080 },
        frameRate: { ideal: 30, max: 30 },
      },
      audio,
    });
  } catch (error) {
    const messages = {
      NotAllowedError: "已取消共享或未授予权限。可以重新选择要共享的屏幕。",
      InvalidStateError: "请回到当前页面，点击按钮重新选择共享屏幕。",
      NotReadableError: "Chrome 无法读取所选画面。请检查系统权限，或选择其他窗口。",
      NotFoundError: "没有找到可以共享的屏幕或窗口。",
    };
    throw new Error(messages[error.name] || "无法开启屏幕共享，请重新选择。", { cause: error });
  }
}

export async function publishScreen(stream, options = {}) {
  const session = new MediaSession(stream, options);
  try {
    const [video] = stream.getVideoTracks();
    if (video?.readyState !== "live") throw new Error("屏幕共享已结束。");
    session.watchVideo(video, "屏幕共享已结束。");
    const pc = await session.createConnection();
    const tracks = [video, ...stream.getAudioTracks().filter(track => track.readyState === "live").slice(0, 1)];
    const transceivers = tracks.map(track => {
      const init = { direction: "sendonly", streams: [stream] };
      if (track.kind === "video") {
        track.contentHint = "detail";
        init.sendEncodings = [{ maxBitrate: 4_000_000, maxFramerate: 30 }];
      }
      return pc.addTransceiver(track, init);
    });
    const description = await session.localDescription(await pc.createOffer());
    const mime = recordingMime(stream);
    const room = await session.allocate(apiRoot, {
      fallbackMime: mime || undefined,
      name: options.name?.trim() || undefined,
      password: options.password || undefined,
      sessionDescription: description,
      tracks: transceivers.map(({ mid, sender }) => ({ mid, kind: sender.track.kind })),
    });
    await pc.setRemoteDescription(room.sessionDescription);
    await session.waitForConnection();
    const updateDemand = state => {
      if (!mime || session.signal.aborted || typeof state.fallbackDemand !== "boolean") return;
      session.fallbackDemand = state.fallbackDemand;
      if (state.fallbackDemand === true && !session.stopRecording) {
        try {
          session.stopRecording = publishSegments(stream, mime, {
            url: session.channelPath, token: session.token, signal: session.signal,
          });
        } catch {
          // Recorder availability can change while the SFU publication is live.
        }
      } else if (state.fallbackDemand === false && session.stopRecording) {
        session.stopRecording();
        session.stopRecording = null;
      }
    };
    const ready = await session.call("ready", {});
    updateDemand(ready);
    if (mime && ready.demandWatch === true) session.watchDemand(updateDemand);
    session.startHeartbeats(mime && typeof ready.fallbackDemand === "boolean" ? 4_000 : 8_000, state => {
      if (!session.watchingDemand) updateDemand(state);
    });
    session.active = true;
    return { id: room.id, name: room.name, password: room.password, stop: session.stop };
  } catch (error) {
    return session.failSetup(error);
  }
}

export async function watchRoom(id, password, options = {}) {
  const now = performance.now();
  const startedAt = Number.isFinite(options.startedAt) ? Math.min(options.startedAt, now) : now;
  const hasRTC = typeof MediaStream === "function" && typeof RTCPeerConnection === "function";
  const supportsFallback = typeof options.onFallback === "function" && segmentMimes.some(canPlaySegments);
  const unsupported = () => new Error("当前浏览器不支持实时视频，请使用支持 WebRTC 的浏览器打开。");
  if (!hasRTC && !supportsFallback) throw unsupported();
  const stream = hasRTC ? new MediaStream() : null;
  const session = new MediaSession(stream, { ...options, viewer: true });
  try {
    session.startViewerClock(startedAt, options);
    options.onProgress?.("authorizing", "正在验证观看口令…");
    const subscription = await session.allocate(`${apiRoot}/${encodeURIComponent(id)}/join`, {
      password, supportsFallback: supportsFallback || undefined, fastStart: supportsFallback || undefined,
    }, id);
    session.playbackStep = "configure";
    session.checkStartupDeadline();
    let decoderStallDelivery;
    const reporters = {
      stop: session.stop,
      reportFirstFrame(path = session.path) {
        if (session.signal.aborted || path !== session.path || path === "switching") return;
        // A backgrounded tab may run this callback before its overdue timer.
        session.checkStartupDeadline();
        session.startup.shown = true;
        session.renderedFrame = true;
        clearTimeout(session.frameTimer);
        clearTimeout(session.startupTimer);
        session.report("first-frame", path);
      },
      reportNoFrame: () => session.report("no-frame"),
      reportFullscreen: () => session.report("fullscreen"),
      reportNeedsPlay(path = session.path) {
        if (path !== session.path || path === "switching" || session.needsPlay) return;
        session.needsPlay = true;
        session.report("needs-play", path);
      },
      reportPlayRequested(path = session.path) {
        if (path !== session.path || !session.needsPlay) return;
        session.needsPlay = false;
        session.report("play-requested", path);
      },
      reportFallbackFailure(reason) {
        const reasons = { startup_timeout: "stalled", stalled: "stalled", decode: "decode", network: "download" };
        if (session.path === "https" && Object.prototype.hasOwnProperty.call(reasons, reason)) {
          session.report("failure", "https", reasons[reason]);
        }
      },
      reportDecoderStall(stalled) {
        if (session.path !== "https") return;
        if (stalled === true) {
          decoderStallDelivery ??= session.report("decoder-stalled", "https", "stalled");
        } else if (stalled === false && decoderStallDelivery) {
          bounded(decoderStallDelivery, 600).then(() => session.report("decoder-resumed", "https"));
          decoderStallDelivery = undefined;
        }
      },
    };
    const { diagnosticId } = subscription;
    if (typeof diagnosticId === "string" && diagnosticId !== subscription.token &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(diagnosticId)) {
      reporters.diagnosticId = diagnosticId;
    }
    if (supportsFallback && canPlaySegments(subscription.fallbackMime)) {
      session.enableFallback(subscription.fallbackMime, options);
    }
    options.onAuthorized?.(reporters);
    session.checkOpen();
    const probe = options.routeProbe?.status(subscription.iceServers);
    if (session.startFallback && (!hasRTC || !subscription.sessionDescription || probe === "unsupported" || probe === "no-candidates")) {
      const reason = !hasRTC || probe === "unsupported" ? "unsupported" :
        probe === "no-candidates" ? "no_candidates" : "sfu_unavailable";
      session.startFallback(reason);
      await unlessAborted(session.fallbackReady, session.signal);
    } else {
      if (!hasRTC) throw unsupported();
      if (!subscription.sessionDescription) throw new Error("实时视频连接不可用，当前设备无法播放此通道的备用视频格式。");
      session.recoverStartup = () => {
        if (session.recoveryAttempted || session.startup.shown || session.signal.aborted || session.path !== "webrtc") return;
        session.recoveryAttempted = true;
        if (session.startFallback) session.startFallback("first_frame_timeout");
        else options.onProgress?.("recovering", "此通道只有实时线路，正在尝试恢复连接。");
      };
      if (session.frameDue || performance.now() - startedAt >= FALLBACK_AFTER_MS) session.recoverStartup();
      const negotiate = (session.path === "webrtc" ? negotiateViewer(session, subscription, options) : session.fallbackReady).catch(error => {
        session.checkOpen();
        if (session.path !== "webrtc") return session.fallbackReady;
        if (session.startFallback && error.name !== "AbortError" && ![401, 403, 404, 410, 429].includes(error.status)) {
          session.startFallback(error.transportReason || (error.status >= 500 ? "sfu_unavailable" : "unsupported"));
          return session.fallbackReady;
        }
        throw error;
      });
      await unlessAborted(session.fallbackReady ? Promise.race([negotiate, session.fallbackReady]) : negotiate, session.signal);
    }
    session.startHeartbeats();
    session.active = true;
    return { stream, get transport() { return session.path; }, ...reporters };
  } catch (error) {
    const messages = {
      configure: "接收设备无法配置实时视频网络。",
      offer: "接收设备无法接受视频格式或连接描述。",
      answer: "接收设备无法完成音视频协商。",
      connect: "无法连接视频网络，请检查网络后重试。",
    };
    if (session.playbackStep && !error.status && error.name !== "AbortError" && !/[㐀-鿿]/.test(error.message)) {
      error = new Error(messages[session.playbackStep] || "无法开始播放。", { cause: error });
    }
    return session.failSetup(error, options);
  }
}

async function negotiateViewer(session, subscription, options) {
  options.onProgress?.("negotiating", "正在协商音视频连接…");
  const pc = await session.createConnection(subscription.iceServers, options.routeProbe);
  session.checkRTC();
  session.listen(pc, "track", ({ track }) => {
    if (session.path !== "webrtc" || session.signal.aborted) return;
    session.stream.addTrack(track);
    if (track.kind === "video") {
      session.watchVideo(track, "视频轨道已停止传输。");
      options.onStream?.(session.stream);
    }
  });
  session.playbackStep = "offer";
  await pc.setRemoteDescription(subscription.sessionDescription);
  session.checkRTC();
  session.playbackStep = "answer";
  options.onProgress?.("gathering", "正在查找可用的网络线路…");
  const answer = await session.localDescription(await pc.createAnswer());
  session.checkRTC();
  await session.call("answer", { sessionDescription: answer }, session.rtc.signal);
  session.checkRTC();
  // The seat is ready on the server. Keep it while an embedded browser awaits
  // a play gesture, even if its transport state still lags behind signaling.
  if (session.startFallback) session.startHeartbeats();
  session.playbackStep = "connect";
  options.onProgress?.("connecting", "正在连接视频网络…");
  await session.waitForConnection();
  session.checkRTC();
  session.report("transport");
  session.playbackStep = "play";
  options.onProgress?.("waiting-video", "视频网络已连接，正在等待画面…");
  await session.waitForState(["track"], () => session.stream.getVideoTracks().length > 0,
    8_000, new Error("视频网络已连接，但未收到视频轨道。"));
}

// Only a fixed set of transport/media facts may cross the playback diagnostic
// boundary. Never send SDP, addresses, candidate IDs, raw stats or ICE credentials.
async function playbackFacts(pc) {
  if (!pc?.getStats) return {};
  const stats = await bounded(pc.getStats(), 250);
  if (!stats) return {};
  const rows = Array.from(stats.values());
  const active = rows.find(row => row.type === "transport" && row.selectedCandidatePairId);
  const pair = stats.get(active?.selectedCandidatePairId) ||
    rows.find(row => row.type === "candidate-pair" && row.nominated && row.state === "succeeded");
  const local = stats.get(pair?.localCandidateId);
  const report = {};
  if (["host", "srflx", "prflx", "relay"].includes(local?.candidateType)) report.candidate = local.candidateType;
  if (local?.candidateType === "relay" && ["udp", "tcp", "tls"].includes(local.relayProtocol)) {
    report.relayProtocol = local.relayProtocol;
  }
  const inbound = rows.filter(row => row.type === "inbound-rtp" && (row.kind ?? row.mediaType) === "video");
  if (inbound.some(row => typeof row.bytesReceived === "number")) {
    report.received = inbound.some(row => row.bytesReceived > 0);
  }
  if (inbound.some(row => typeof row.framesDecoded === "number")) {
    report.decoded = inbound.some(row => row.framesDecoded > 0);
  }
  return report;
}

function bounded(operation, milliseconds) {
  let timer;
  const deadline = new Promise(resolve => { timer = setTimeout(resolve, milliseconds); });
  return Promise.race([operation, deadline]).finally(() => clearTimeout(timer));
}

async function unlessAborted(operation, signal) {
  if (!signal) return operation;
  let cancel;
  const cancelled = new Promise((_, reject) => {
    cancel = () => reject(signal.reason ?? abortError());
    if (signal.aborted) cancel();
    else signal.addEventListener("abort", cancel, { once: true });
  });
  try {
    return await Promise.race([operation, cancelled]);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

// One browser connection owns its tracks, server lease and shutdown listeners.
class MediaSession {
  constructor(stream, { onEnd, signal, lastAttempt = false, viewer = false }) {
    this.stream = stream;
    this.onEnd = onEnd;
    this.lastAttempt = lastAttempt;
    this.viewer = viewer;
    this.controller = new AbortController();
    this.signal = this.controller.signal;
    this.rtc = new AbortController();
    this.path = "webrtc";
    this.listeners = [];
    this.stop = () => this.close();
    this.listen(window, "pagehide", this.stop);
    if (signal) this.listen(signal, "abort", this.stop);
    if (signal?.aborted) this.stop();
  }

  listen(target, event, listener) {
    if (this.signal.aborted) return;
    target.addEventListener(event, listener);
    this.listeners.push(() => target.removeEventListener(event, listener));
  }

  checkOpen() {
    if (this.signal.aborted) throw this.endReason;
  }

  checkRTC() {
    this.checkOpen();
    if (this.rtc.signal.aborted) throw abortError();
  }

  startViewerClock(startedAt, { signal, onProgress }) {
    // An automatic SFU retry in the same view is still the original click.
    const previous = signal && startupByView.get(signal);
    this.startup = previous?.startedAt === startedAt ? previous : { startedAt, shown: false };
    if (signal) startupByView.set(signal, this.startup);
    if (this.signal.aborted || this.startup.shown) return;
    const elapsed = performance.now() - startedAt;
    this.frameTimer = setTimeout(() => {
      this.frameDue = true;
      if (this.recoverStartup) this.recoverStartup();
      else if (!this.token) onProgress?.("authorizing", "正在验证口令，验证通过后会尝试可用的播放线路。");
    }, Math.max(0, FALLBACK_AFTER_MS - elapsed));
    this.startupTimer = setTimeout(() => this.checkStartupDeadline(true), Math.max(0, FIRST_FRAME_DEADLINE_MS - elapsed));
  }

  checkStartupDeadline(timerFired = false) {
    const startup = this.startup;
    if (startup.shown || startup.reported || this.signal.aborted) return;
    if (!startup.deadline && (timerFired || performance.now() - startup.startedAt >= FIRST_FRAME_DEADLINE_MS)) {
      startup.deadline = { path: this.path === "https" ? "https" : "webrtc", step: this.playbackStep || "configure",
        reason: this.needsPlay ? "needs_play" : "first_frame_timeout" };
    }
    if (startup.deadline && this.token && this.playbackStep) {
      const { path, step, reason } = startup.deadline;
      startup.reported = true;
      startup.delivery = this.report("startup-timeout", path, reason, step);
    }
  }

  enableFallback(mime, options) {
    this.fallbackReady = new Promise((resolve, reject) => {
      this.startFallback = reason => {
        if (this.signal.aborted || this.path !== "webrtc") return;
        this.path = "switching";
        this.report("failure", "webrtc", reason);
        this.closeRTC();
        options.onProgress?.("fallback", "正在切换到 HTTPS 备用线路…");
        this.call("fallback", { reason, step: this.playbackStep }).then(result => {
          this.checkOpen();
          if (result.ok !== true || result.fallbackMime !== mime) throw new Error("备用线路的视频格式不可用。");
          this.path = "https";
          this.playbackStep = "play";
          this.renderedFrame = this.needsPlay = false;
          this.report("path-switch", "https", reason);
          options.onFallback({ url: this.channelPath, token: this.token, mime, signal: this.signal }, reason);
        }).then(resolve, error => {
          if (this.path === "switching" && !this.signal.aborted && error.name !== "AbortError" &&
              ![401, 403, 404, 410].includes(error.status)) {
            this.report("unavailable", "webrtc", "fallback_setup_failed");
          }
          if (this.active) {
            const code = error.code === "CHANNEL_GONE" ? "channel_closed" :
              [401, 403].includes(error.status) ? "seat_expired" : "connection_lost";
            this.close(error, code);
          }
          reject(error);
        });
      };
    });
  }

  transportError(message, reason = "ice_failed") {
    const error = new Error(message);
    if (this.playbackStep) {
      error.code = "MEDIA_TRANSPORT_FAILED";
      error.transportReason = reason;
    }
    return error;
  }

  transportFailed(message, reason) {
    if (this.startFallback) this.startFallback(reason);
    else this.close(this.transportError(message, reason));
  }

  async createConnection(iceServers, routeProbe) {
    if (!Array.isArray(iceServers)) {
      ({ iceServers } = await request("/api/ice", { signal: this.rtc.signal }));
    }
    this.checkRTC();
    this.hasRelay = iceServers.some(server => [].concat(server.urls || []).some(url => /^turns?:/i.test(url)));
    this.pc = routeProbe?.take(iceServers) ?? new RTCPeerConnection({ iceServers, bundlePolicy: "max-bundle" });
    const changed = event => {
      if (this.rtc.signal.aborted) return;
      const states = [this.pc.connectionState, this.pc.iceConnectionState, event.target?.state];
      if (states.includes("failed")) {
        this.transportFailed("媒体网络连接失败，请重新连接。", "ice_failed");
      } else if (states.includes("disconnected")) {
        // Brief network changes may recover on the existing transport.
        if (!this.disconnectTimer) {
          this.disconnectTimer = setTimeout(() => this.transportFailed("媒体连接已中断。", "disconnected"),
            this.startFallback ? 5_000 : 12_000);
        }
      } else {
        clearTimeout(this.disconnectTimer);
        this.disconnectTimer = undefined;
      }
    };
    this.listen(this.pc, "connectionstatechange", changed);
    this.listen(this.pc, "iceconnectionstatechange", changed);
    if (this.playbackStep) this.listen(this.pc, "track", ({ receiver }) => {
      if (receiver?.transport) this.listen(receiver.transport, "statechange", changed);
    });
    return this.pc;
  }

  watchVideo(track, message) {
    this.listen(track, "ended", () => {
      if (!this.rtc.signal.aborted) this.close(new Error(message), "track_ended");
    });
  }

  async localDescription(description) {
    this.checkRTC();
    await this.pc.setLocalDescription(description);
    // Signaling is non-trickle: a host candidate cannot stand in for a TURN/TLS
    // allocation. Wait to completion, bounded so an unreachable relay cannot block
    // the direct candidates we did gather.
    await this.waitForState(["icegatheringstatechange"], () => this.pc.iceGatheringState === "complete",
      this.hasRelay ? 10_000 : 3_000);
    const { type, sdp } = this.pc.localDescription;
    if (this.playbackStep && !/^a=candidate:/m.test(sdp)) {
      const message = "未找到可用的媒体网络线路，请检查网络后重试。";
      throw this.startFallback ? this.transportError(message, "no_candidates") : new Error(message);
    }
    return { type, sdp };
  }

  async waitForConnection() {
    const pc = this.pc;
    const ready = async () => {
      const dtls = (pc.getReceivers?.() ?? []).map(receiver => receiver.transport?.state).filter(Boolean);
      const states = [pc.connectionState, pc.iceConnectionState, ...dtls];
      if (states.includes("failed")) throw this.transportError("媒体安全连接未能建立。");
      if (states.includes("closed")) throw new Error("媒体安全连接未能建立。");
      if (states.includes("disconnected")) return false;
      if (this.renderedFrame) return true;
      if (pc.connectionState === "connected") return true;
      const iceReady = ["connected", "completed"].includes(pc.iceConnectionState);
      if (iceReady && (dtls.includes("connected") || (!pc.connectionState && !dtls.length))) return true;
      // Some old engines leave connectionState at "connecting" even after video
      // arrives. Inbound RTP proves encrypted media made it across the transport.
      if (!this.playbackStep) return false;
      return (await playbackFacts(pc).catch(() => ({}))).received === true;
    };
    await this.waitForState(["connectionstatechange", "iceconnectionstatechange"], ready,
      this.startFallback ? undefined : 25_000, this.transportError("视频网络连接超时，请切换网络后重试。"), 1_000);
  }

  waitForState(events, isReady, timeout, timeoutError, pollInterval) {
    this.checkRTC();
    return new Promise((resolve, reject) => {
      let finished = false;
      const finish = error => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        clearInterval(poll);
        for (const event of events) this.pc.removeEventListener(event, check);
        this.rtc.signal.removeEventListener("abort", abort);
        if (error) reject(error);
        else resolve();
      };
      const check = async () => {
        try { if (await isReady()) finish(); }
        catch (error) { finish(error); }
      };
      const abort = () => finish(this.endReason ?? abortError());
      const timer = timeout && setTimeout(() => finish(timeoutError), timeout);
      const poll = pollInterval && setInterval(check, pollInterval);
      for (const event of events) this.pc.addEventListener(event, check);
      this.rtc.signal.addEventListener("abort", abort, { once: true });
      check();
    });
  }

  async allocate(path, body, id) {
    this.checkOpen();
    // Even after a local cancel, collect the in-flight allocation so we can release
    // its seat using the bearer token returned by the server.
    const result = await request(path, { body });
    this.channelPath = `${apiRoot}/${encodeURIComponent(id || result.id)}`;
    this.token = result.token;
    if (this.signal.aborted) {
      this.release();
      this.checkOpen();
    }
    return result;
  }

  call(operation, body, signal = this.signal) {
    return request(`${this.channelPath}/${operation}`, { token: this.token, body, signal });
  }

  watchDemand(updateDemand) {
    const poll = async () => {
      let delay = 0;
      const known = this.fallbackDemand === true;
      try {
        const state = await request(`${this.channelPath}/demand`, {
          body: { known }, token: this.token, signal: this.signal, timeoutMs: 25_000,
        });
        if (typeof state.fallbackDemand !== "boolean") throw new Error("Invalid demand response");
        this.watchingDemand = true;
        updateDemand(state);
        if (known === state.fallbackDemand) delay = 200;
      } catch (error) {
        // Ordinary lease heartbeats still carry demand during a watch outage.
        this.watchingDemand = false;
        if ([401, 403, 404, 405, 410].includes(error.status)) return;
        delay = 1_000;
      }
      if (!this.signal.aborted) this.demandTimer = setTimeout(poll, delay);
    };
    this.watchingDemand = true;
    poll();
  }

  startHeartbeats(interval = 8_000, onHeartbeat) {
    this.checkOpen();
    if (this.heartbeatTimer) return;
    let lastSuccess = Date.now();
    const refresh = async () => {
      try {
        const state = await this.call("heartbeat", {});
        lastSuccess = Date.now();
        onHeartbeat?.(state);
      } catch (error) {
        if (this.signal.aborted) return;
        if ([404, 410].includes(error.status) && error.code === "CHANNEL_GONE") {
          this.close(new Error("投屏已结束。"), "channel_closed");
          return;
        }
        if ([401, 403].includes(error.status)) {
          this.close(new Error("连接授权已失效，请重新加入。"), "seat_expired");
          return;
        }
        if (Date.now() - lastSuccess >= 55_000) {
          this.close(new Error("与通道的连接已超时，请重新连接。"));
          return;
        }
      }
      if (!this.signal.aborted) this.heartbeatTimer = setTimeout(refresh, interval);
    };
    this.heartbeatTimer = setTimeout(refresh, interval);
  }

  report(event, path = this.path, reason, step = this.playbackStep) {
    if (!this.playbackStep || !this.token || this.signal.aborted || path === "switching") return;
    if (!this.reported) this.reported = new Set();
    const key = path + "/" + event;
    if (this.reported.has(key) && event !== "needs-play" && event !== "play-requested") return;
    this.reported.add(key);
    const body = { event, path, step, reason };
    const ice = this.pc?.iceConnectionState;
    const connection = this.pc?.connectionState;
    if (path === "webrtc" && ["new", "checking", "connected", "completed", "failed", "disconnected", "closed"].includes(ice)) body.ice = ice;
    if (path === "webrtc" && ["new", "connecting", "connected", "disconnected", "failed", "closed"].includes(connection)) body.connection = connection;
    const stats = path === "webrtc" && event !== "unavailable" && event !== "startup-timeout";
    const facts = playbackFacts(stats ? this.pc : null).catch(() => ({}));
    const prior = event === "first-frame" && this.startup?.delivery;
    const delivery = Promise.all([facts, prior ? bounded(prior, 600) : undefined]).then(([facts]) =>
      request(`${this.channelPath}/playback`, { token: this.token, body: { ...body, ...facts }, keepalive: true })
    ).catch(() => {});
    if (event === "failure" || event === "unavailable" || event === "startup-timeout") {
      this.failureDelivery = this.failureDelivery ? Promise.all([this.failureDelivery, delivery]) : delivery;
    }
    return delivery;
  }

  release() {
    if (this.token && !this.released) {
      const leave = () => request(`${this.channelPath}/leave`, {
        token: this.token, body: {}, keepalive: true,
      }).then(
        result => result.ok === true && (!this.viewer || result.mediaSeatReleased === true),
        error => !this.viewer && error.status === 404 && error.code === "CHANNEL_GONE",
      );
      // A failed connection can free the seat before the diagnostic reaches the
      // server. Give it a bounded head start; local capture and playback stop now.
      this.released = this.failureDelivery ? bounded(this.failureDelivery, 600).then(leave) : leave();
    }
    return this.released;
  }

  closeRTC() {
    if (this.rtc.signal.aborted) return;
    this.rtc.abort();
    clearTimeout(this.frameTimer);
    clearTimeout(this.disconnectTimer);
    this.pc?.close();
    for (const track of this.stream?.getTracks() ?? []) track.stop();
  }

  close(error, reasonCode = "connection_lost") {
    if (this.signal.aborted) return this.released;
    // HTTPS media failures are reported by the player. A closed room or expired
    // lease should not turn a working HTTPS stream into a critical decoder error.
    if (error && error.name !== "AbortError" && this.path === "webrtc") {
      if (this.lastAttempt && !this.startFallback && error.code === "MEDIA_TRANSPORT_FAILED") {
        this.report("unavailable", "webrtc", "rtc_exhausted");
      } else {
        this.report("failure");
      }
    }
    this.endReason = error ?? abortError();
    this.controller.abort(this.endReason);
    for (const removeListener of this.listeners) removeListener();
    this.listeners.length = 0;
    clearTimeout(this.heartbeatTimer);
    clearTimeout(this.demandTimer);
    clearTimeout(this.startupTimer);
    this.closeRTC();
    this.stopRecording?.();
    const released = this.release();
    if (this.active && error) {
      this.onEnd?.(error.message, error.code === "MEDIA_TRANSPORT_FAILED" ? "media_transport_failed" : reasonCode);
    }
    return released;
  }

  async failSetup(error, { signal, onProgress } = {}) {
    // A stopped capture can make a pending WebRTC method reject with InvalidStateError.
    // Preserve the original reason so callers distinguish a cancellation from an outage.
    const cause = this.signal.aborted ? this.endReason : error;
    const released = this.close(cause);
    if (cause.code === "MEDIA_TRANSPORT_FAILED") {
      if (!signal?.aborted) onProgress?.("releasing", "正在结束上一次媒体连接…");
      // Navigation cancels this wait while the authenticated leave continues.
      const confirmed = await unlessAborted(released, signal);
      if (signal?.aborted) throw signal.reason ?? abortError();
      // A second subscription must never use another seat while cleanup is uncertain.
      if (!confirmed) {
        const error = new Error(cause.message, { cause });
        error.code = "MEDIA_SEAT_UNCONFIRMED";
        throw error;
      }
    }
    throw cause;
  }
}
