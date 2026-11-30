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
    response = await fetch(path, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        ...(body !== undefined && { "Content-Type": "application/json" }),
        ...(token && { Authorization: `Bearer ${token}` }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: "no-store",
      keepalive,
      signal: controller.signal,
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
    session.failSetup(error);
  }
}

export async function watchRoom(id, password, options = {}) {
  if (typeof MediaStream !== "function" || typeof RTCPeerConnection !== "function") {
    throw new Error("当前浏览器不支持实时视频，请使用支持 WebRTC 的浏览器打开。");
  }
  const stream = new MediaStream();
  const session = new MediaSession(stream, options);
  try {
    const pc = await session.createConnection();
    session.listen(pc, "track", ({ track }) => {
      stream.addTrack(track);
      if (track.kind === "video") session.watchVideo(track, "投屏已结束。");
    });
    const subscription = await session.allocate(`${apiRoot}/${encodeURIComponent(id)}/join`, { password }, id);
    await pc.setRemoteDescription(subscription.sessionDescription);
    const answer = await session.localDescription(await pc.createAnswer());
    await session.call("answer", { sessionDescription: answer });
    await session.waitForConnection();
    if (!stream.getVideoTracks().length) throw new Error("通道未提供视频轨道，请重试。");
    session.startHeartbeats();
    return { stream, stop: session.stop };
  } catch (error) {
    session.failSetup(error);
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

  async createConnection() {
    const { iceServers } = await request("/api/ice", { signal: this.signal });
    this.checkOpen();
    this.pc = new RTCPeerConnection({ iceServers, bundlePolicy: "max-bundle" });
    this.stateEvent = "connectionState" in this.pc ? "connectionstatechange" : "iceconnectionstatechange";
    this.listen(this.pc, this.stateEvent, () => {
      clearTimeout(this.disconnectTimer);
      const state = this.pc.connectionState ?? this.pc.iceConnectionState;
      if (state === "failed") this.close(new Error("媒体连接失败，请重新连接。"));
      if (state === "disconnected") {
        // A temporary loss of connectivity can recover without renegotiation.
        this.disconnectTimer = setTimeout(() => this.close(new Error("媒体连接已中断。")), 12_000);
      }
    });
    return this.pc;
  }

  watchVideo(track, message) {
    this.listen(track, "ended", () => this.close(new Error(message)));
  }

  async localDescription(description) {
    await this.pc.setLocalDescription(description);
    // SFU signaling has no trickle endpoint. Include gathered candidates, and let ICE
    // proceed with the available interfaces if a STUN or TURN server is unreachable.
    await this.waitForState("icegatheringstatechange", () => this.pc.iceGatheringState === "complete", 3_000);
    const { type, sdp } = this.pc.localDescription;
    return { type, sdp };
  }

  waitForConnection() {
    return this.waitForState(this.stateEvent, () => {
      const state = this.pc.connectionState ?? this.pc.iceConnectionState;
      return state === "connected" || state === "completed";
    }, 25_000, "无法建立媒体连接，请检查网络后重试。");
  }

  waitForState(eventName, isReady, timeout, timeoutMessage) {
    this.checkOpen();
    if (isReady()) return;
    return new Promise((resolve, reject) => {
      const finish = error => {
        clearTimeout(timer);
        this.pc.removeEventListener(eventName, check);
        this.signal.removeEventListener("abort", abort);
        if (error) reject(error);
        else resolve();
      };
      const check = () => { if (isReady()) finish(); };
      const abort = () => finish(this.endReason);
      const timer = setTimeout(() => finish(timeoutMessage && new Error(timeoutMessage)), timeout);
      this.pc.addEventListener(eventName, check);
      this.signal.addEventListener("abort", abort, { once: true });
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
        if ([401, 403, 404, 410].includes(error.status)) {
          this.close(new Error("投屏已结束。"));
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

  release() {
    if (this.token && !this.released) {
      // On page exit the server lease is the fallback if delivery cannot finish.
      this.released = request(`${this.channelPath}/leave`, {
        token: this.token, body: {}, keepalive: true,
      }).then(
        result => result.ok === true,
        error => error.status === 404 && error.code === "CHANNEL_GONE",
      );
    }
    return this.released;
  }

  close(error) {
    if (this.signal.aborted) return this.released;
    this.endReason = error ?? abortError();
    this.controller.abort(this.endReason);
    for (const removeListener of this.listeners) removeListener();
    this.listeners.length = 0;
    clearTimeout(this.heartbeatTimer);
    clearTimeout(this.disconnectTimer);
    this.pc?.close();
    for (const track of this.stream.getTracks()) track.stop();
    const released = this.release();
    if (this.active && error) this.onEnd?.(error.message);
    return released;
  }

  failSetup(error) {
    // A stopped capture can make a pending WebRTC method reject with InvalidStateError.
    // Preserve the original reason so callers distinguish a cancellation from an outage.
    const cause = this.signal.aborted ? this.endReason : error;
    this.close();
    throw cause;
  }
}
