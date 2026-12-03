const apiRoot = "/api/channels";
const abortError = () => new DOMException("操作已取消", "AbortError");

async function request(path, { body, token, signal, keepalive = false } = {}) {
  if (signal?.aborted) throw signal.reason ?? abortError();
  // Android WebView 75 supports AbortController but lacks AbortSignal.any and timeout.
  const controller = new AbortController();
  const cancel = () => controller.abort();
  signal?.addEventListener("abort", cancel);
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    cancel();
  }, 15_000);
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
    const room = await session.allocate(apiRoot, {
      name: options.name?.trim() || undefined,
      password: options.password || undefined,
      sessionDescription: description,
      tracks: transceivers.map(({ mid, sender }) => ({ mid, kind: sender.track.kind })),
    });
    await pc.setRemoteDescription(room.sessionDescription);
    await session.waitForConnection();
    await session.call("ready", {});
    session.startHeartbeats();
    return { id: room.id, name: room.name, password: room.password, stop: session.stop };
  } catch (error) {
    return session.failSetup(error);
  }
}

export async function watchRoom(id, password, options = {}) {
  if (typeof MediaStream !== "function" || typeof RTCPeerConnection !== "function") {
    throw new Error("当前浏览器不支持实时视频，请使用支持 WebRTC 的浏览器打开。");
  }
  const stream = new MediaStream();
  const session = new MediaSession(stream, options);
  try {
    options.onProgress?.("authorizing", "正在验证观看口令…");
    const subscription = await session.allocate(`${apiRoot}/${encodeURIComponent(id)}/join`, { password }, id);
    session.playbackStep = "configure";
    // The UI can already be fullscreen. Give it the diagnostic methods as soon
    // as the server authorizes this seat, including for connections that fail.
    const reporters = {
      reportFirstFrame: () => {
        session.renderedFrame = true;
        session.report("first-frame");
      },
      reportNoFrame: () => session.report("no-frame"),
      reportFullscreen: () => session.report("fullscreen"),
      reportNeedsPlay: () => session.report("needs-play"),
    };
    options.onAuthorized?.(reporters);
    options.onProgress?.("negotiating", "正在协商音视频连接…");
    const pc = await session.createConnection(subscription.iceServers);
    session.listen(pc, "track", ({ track }) => {
      stream.addTrack(track);
      if (track.kind === "video") {
        session.watchVideo(track, "视频轨道已停止传输。");
        // Attach immediately: some WebViews receive frames before their aggregate
        // connectionState changes. Only the authenticated offer can create this track.
        options.onStream?.(stream);
      }
    });
    session.playbackStep = "offer";
    await pc.setRemoteDescription(subscription.sessionDescription);
    session.playbackStep = "answer";
    options.onProgress?.("gathering", "正在查找可用的网络线路…");
    const answer = await session.localDescription(await pc.createAnswer());
    await session.call("answer", { sessionDescription: answer });
    session.playbackStep = "connect";
    options.onProgress?.("connecting", "正在连接视频网络…");
    await session.waitForConnection();
    session.report("transport");
    session.playbackStep = "play";
    options.onProgress?.("waiting-video", "视频网络已连接，正在等待画面…");
    await session.waitForState(["track"], () => stream.getVideoTracks().length > 0,
      8_000, new Error("视频网络已连接，但未收到视频轨道。"));
    session.startHeartbeats();
    return { stream, stop: session.stop, ...reporters };
  } catch (error) {
    const messages = {
      configure: "接收设备无法配置实时视频网络。",
      offer: "接收设备无法接受视频格式或连接描述。",
      answer: "接收设备无法完成音视频协商。",
      connect: "无法连接视频网络，请检查网络后重试。",
    };
    if (session.playbackStep && error.name !== "AbortError" && !/[\u3400-\u9fff]/.test(error.message)) {
      error = new Error(messages[session.playbackStep] || "无法开始播放。", { cause: error });
    }
    return session.failSetup(error, options);
  }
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

async function waitForRelease(released, signal) {
  if (!signal) return released;
  if (signal.aborted) throw signal.reason ?? abortError();
  let cancel;
  const cancelled = new Promise((_, reject) => {
    cancel = () => reject(signal.reason ?? abortError());
    signal.addEventListener("abort", cancel, { once: true });
  });
  try {
    // Navigation cancels the wait while the authenticated leave finishes independently.
    return await Promise.race([released, cancelled]);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

// One browser connection owns its tracks, server lease and shutdown listeners.
class MediaSession {
  constructor(stream, { onEnd, signal }) {
    this.stream = stream;
    this.onEnd = onEnd;
    this.controller = new AbortController();
    this.signal = this.controller.signal;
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

  transportError(message) {
    const error = new Error(message);
    if (this.playbackStep) error.code = "MEDIA_TRANSPORT_FAILED";
    return error;
  }

  async createConnection(iceServers) {
    if (!Array.isArray(iceServers)) {
      ({ iceServers } = await request("/api/ice", { signal: this.signal }));
    }
    this.checkOpen();
    this.hasRelay = iceServers.some(server => [].concat(server.urls || []).some(url => /^turns?:/i.test(url)));
    this.pc = new RTCPeerConnection({ iceServers, bundlePolicy: "max-bundle" });
    const changed = event => {
      const states = [this.pc.connectionState, this.pc.iceConnectionState, event.target?.state];
      if (states.includes("failed")) {
        this.close(this.transportError("媒体网络连接失败，请重新连接。"));
      } else if (states.includes("disconnected")) {
        // Brief network changes may recover on the existing transport.
        if (!this.disconnectTimer) {
          this.disconnectTimer = setTimeout(() => this.close(this.transportError("媒体连接已中断。")), 12_000);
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
    this.listen(track, "ended", () => this.close(new Error(message), "track_ended"));
  }

  async localDescription(description) {
    await this.pc.setLocalDescription(description);
    // Signaling is non-trickle: a host candidate cannot stand in for a TURN/TLS
    // allocation. Wait to completion, bounded so an unreachable relay cannot block
    // the direct candidates we did gather.
    await this.waitForState(["icegatheringstatechange"], () => this.pc.iceGatheringState === "complete",
      this.hasRelay ? 10_000 : 3_000);
    const { type, sdp } = this.pc.localDescription;
    if (this.playbackStep && !/^a=candidate:/m.test(sdp)) throw new Error("未找到可用的媒体网络线路，请检查网络后重试。");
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
      25_000, this.transportError("视频网络连接超时，请切换网络后重试。"), 1_000);
  }

  waitForState(events, isReady, timeout, timeoutError, pollInterval) {
    this.checkOpen();
    return new Promise((resolve, reject) => {
      let finished = false;
      const finish = error => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        clearInterval(poll);
        for (const event of events) this.pc.removeEventListener(event, check);
        this.signal.removeEventListener("abort", abort);
        if (error) reject(error);
        else resolve();
      };
      const check = async () => {
        try { if (await isReady()) finish(); }
        catch (error) { finish(error); }
      };
      const abort = () => finish(this.endReason);
      const timer = setTimeout(() => finish(timeoutError), timeout);
      const poll = pollInterval && setInterval(check, pollInterval);
      for (const event of events) this.pc.addEventListener(event, check);
      this.signal.addEventListener("abort", abort, { once: true });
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

  call(operation, body) {
    return request(`${this.channelPath}/${operation}`, { token: this.token, body, signal: this.signal });
  }

  startHeartbeats() {
    this.checkOpen();
    this.active = true;
    let lastSuccess = Date.now();
    const refresh = async () => {
      try {
        await this.call("heartbeat", {});
        lastSuccess = Date.now();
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
      if (!this.signal.aborted) this.heartbeatTimer = setTimeout(refresh, 8_000);
    };
    this.heartbeatTimer = setTimeout(refresh, 8_000);
  }

  report(event) {
    if (!this.playbackStep || !this.token || this.signal.aborted) return;
    if (!this.reported) this.reported = new Set();
    if (this.reported.has(event)) return;
    this.reported.add(event);
    const body = { event, step: this.playbackStep };
    const ice = this.pc?.iceConnectionState;
    const connection = this.pc?.connectionState;
    if (["new", "checking", "connected", "completed", "failed", "disconnected", "closed"].includes(ice)) body.ice = ice;
    if (["new", "connecting", "connected", "disconnected", "failed", "closed"].includes(connection)) body.connection = connection;
    const delivery = playbackFacts(this.pc).catch(() => ({})).then(facts =>
      request(`${this.channelPath}/playback`, { token: this.token, body: { ...body, ...facts }, keepalive: true })
    ).catch(() => {});
    if (event === "failure") this.failureDelivery = delivery;
  }

  release() {
    if (this.token && !this.released) {
      const leave = () => request(`${this.channelPath}/leave`, {
        token: this.token, body: {}, keepalive: true,
      }).then(
        result => result.ok === true,
        error => error.status === 404 && error.code === "CHANNEL_GONE",
      );
      // A failed connection can free the seat before the diagnostic reaches the
      // server. Give it a bounded head start; local capture and playback stop now.
      this.released = this.failureDelivery ? bounded(this.failureDelivery, 600).then(leave) : leave();
    }
    return this.released;
  }

  close(error, reasonCode = "connection_lost") {
    if (this.signal.aborted) return this.released;
    if (error && error.name !== "AbortError") this.report("failure");
    this.endReason = error ?? abortError();
    this.controller.abort(this.endReason);
    for (const removeListener of this.listeners) removeListener();
    this.listeners.length = 0;
    clearTimeout(this.heartbeatTimer);
    clearTimeout(this.disconnectTimer);
    this.pc?.close();
    for (const track of this.stream.getTracks()) track.stop();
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
      const confirmed = await waitForRelease(released, signal);
      if (signal?.aborted) throw signal.reason ?? abortError();
      // A second subscription must never use another seat while cleanup is uncertain.
      if (!confirmed) throw new Error(cause.message, { cause });
    }
    throw cause;
  }
}
