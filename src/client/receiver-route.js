// Probe before a room is chosen. Only the authenticated SFU negotiation can
// establish whether a candidate will actually carry the shared screen.
export function prepareReceiverRoute() {
  const controller = new AbortController();
  const expiresAt = Date.now() + 30_000;
  let configuration;
  let probe;
  let standby;
  let state = typeof RTCPeerConnection === "function" ? "unknown" : "unsupported";
  let stopped = false;

  function endTest() {
    controller.abort();
    if (probe) {
      probe.onicecandidate = null;
      probe.close();
      probe = undefined;
    }
    clearTimeout(testTimer);
  }

  function stop() {
    stopped = true;
    endTest();
    standby?.close();
    standby = undefined;
    clearTimeout(expiryTimer);
  }

  const testTimer = setTimeout(endTest, 2500);
  const expiryTimer = setTimeout(stop, expiresAt - Date.now());

  async function test() {
    const response = await fetch("/api/ice", {
      mode: "same-origin", credentials: "same-origin", cache: "no-store", signal: controller.signal,
    });
    if (!response.ok) return;
    const { iceServers } = await response.json();
    if (!Array.isArray(iceServers) || controller.signal.aborted || state === "unsupported") return;
    configuration = JSON.stringify(iceServers);
    const config = { iceServers, bundlePolicy: "max-bundle" };
    probe = new RTCPeerConnection(config);
    const testing = probe;
    testing.onicecandidate = ({ candidate }) => {
      if (probe !== testing) return;
      if (candidate?.candidate && state !== "ready") {
        state = "ready";
        // The probe has a local offer. Keep a separate, unnegotiated connection
        // with pooled candidates to consume the real SFU offer after admission.
        try { standby = new RTCPeerConnection({ ...config, iceCandidatePoolSize: 1 }); }
        catch { /* Some WebViews support WebRTC without candidate pooling. */ }
      } else if (candidate === null) {
        if (state !== "ready") state = "no-candidates";
        endTest();
      }
    };
    testing.createDataChannel("probe");
    const offer = await testing.createOffer();
    if (probe === testing) await testing.setLocalDescription(offer);
  }

  test().catch(endTest);
  const matches = servers => !stopped && Date.now() < expiresAt && configuration === JSON.stringify(servers);
  return {
    get expired() { return stopped || Date.now() >= expiresAt; },
    status(servers) {
      if (state === "unsupported") return state;
      return matches(servers) ? state : "unknown";
    },
    take(servers) {
      const pc = matches(servers) ? standby : undefined;
      if (pc) standby = undefined;
      stop();
      return pc ?? null;
    },
    stop,
  };
}
