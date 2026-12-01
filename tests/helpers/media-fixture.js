export function supplyBrowser(t, peer, configured = () => {}) {
  const globals = {
    window: new EventTarget(),
    RTCPeerConnection: class { constructor(configuration) { configured(configuration); return peer; } },
    MediaStream: class {
      tracks = [];
      addTrack(track) { this.tracks.push(track); }
      getTracks() { return this.tracks; }
      getVideoTracks() { return this.tracks.filter(track => track.kind === "video"); }
    },
  };
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else delete globalThis[key];
    });
  }
}

export const hostCandidate = "a=candidate:1 1 udp 1 192.0.2.1 5000 typ host\r\n";
export const relayCandidate = "a=candidate:2 1 udp 2 192.0.2.2 8000 typ relay\r\n";
export const trialRelay = { urls: ["turns:turn.example:443?transport=tcp"], username: "temporary", credential: "secret" };

export function setupReceiver(t, { iceServers, badOffer = false, dtlsState, relayDelay = 0, heartbeatError, noStats = false } = {}) {
  const gatherStarted = Promise.withResolvers();
  const track = Object.assign(new EventTarget(), { kind: "video", stop: t.mock.fn() });
  const configurations = [];
  const peer = Object.assign(new EventTarget(), {
    connectionState: "connected", iceConnectionState: "connected", iceGatheringState: "complete",
    getReceivers: () => [{ transport: dtlsState ? { state: dtlsState } : undefined }],
    getStats: async () => new Map([
      ["dtls", { type: "transport", selectedCandidatePairId: "pair" }],
      ["pair", { type: "candidate-pair", localCandidateId: "local" }],
      ["local", { type: "local-candidate", candidateType: "relay", relayProtocol: "tls", address: "private.example" }],
      ["video", { type: "inbound-rtp", kind: "video", bytesReceived: 123, framesDecoded: 1 }],
    ]),
    setRemoteDescription() {
      if (badOffer) throw new DOMException("Unsupported format", "InvalidAccessError");
      this.dispatchEvent(Object.assign(new Event("track"), { track }));
    },
    createAnswer: () => ({ type: "answer", sdp: "v=0\r\n" }),
    setLocalDescription(answer) {
      this.localDescription = { type: answer.type, sdp: answer.sdp + hostCandidate };
      if (relayDelay) {
        this.iceGatheringState = "gathering";
        setTimeout(() => {
          this.localDescription.sdp += relayCandidate;
          this.iceGatheringState = "complete";
          this.dispatchEvent(new Event("icegatheringstatechange"));
        }, relayDelay);
      }
      gatherStarted.resolve();
    },
    close: t.mock.fn(),
  });
  if (noStats) delete peer.getStats;
  supplyBrowser(t, peer, config => configurations.push(config));
  const calls = [];
  t.mock.method(globalThis, "fetch", async (path, init) => {
    calls.push({ operation: path.split("/").pop(), body: init.body && JSON.parse(init.body), headers: init.headers });
    if (path.endsWith("/join")) return Response.json({
      token: "seat", sessionDescription: { type: "offer", sdp: "private offer" }, iceServers,
    });
    if (path === "/api/ice") return Response.json({ iceServers: [] });
    if (path.endsWith("/heartbeat") && heartbeatError) {
      return Response.json({ error: "状态已改变", code: heartbeatError.code }, { status: heartbeatError.status });
    }
    return Response.json({ ok: true });
  });
  return { calls, configurations, peer, gatherStarted };
}
