// A restricted receiver may use only the deployed app's authenticated TURN/TLS
// endpoints on port 443. Never return candidate addresses, URLs or credentials.
(() => {
  const isTls443 = url => /^turns:(?:\[[a-f0-9:.]+\]|[a-z0-9.-]+):443\?transport=tcp$/i.test(url);

  function restrict(config = {}) {
    const iceServers = [];
    for (const server of config.iceServers ?? []) {
      const urls = [server.urls].flat().filter(isTls443);
      if (urls.length && server.username && server.credential) {
        iceServers.push({ ...server, urls });
      }
    }
    return { ...config, iceServers, iceTransportPolicy: "relay" };
  }

  window.RTCPeerConnection = class extends RTCPeerConnection {
    constructor(config) { super(restrict(config)); }
    setConfiguration(config) { super.setConfiguration(restrict(config)); }
  };

  window.castTestSelectedRelay = async () => {
    for (const peer of window.castTestPeers) {
      const stats = await peer.getStats();
      const video = [...stats.values()].find(r => r.type === "inbound-rtp" && r.kind === "video" && r.framesDecoded > 0);
      if (!video) continue;
      const transport = stats.get(video.transportId);
      const pair = stats.get(transport?.selectedCandidatePairId);
      const local = stats.get(pair?.localCandidateId);
      const config = peer.getConfiguration();
      const urls = config.iceServers.flatMap(server => server.urls);
      return { candidateType: local?.candidateType, relayProtocol: local?.relayProtocol,
        onlyTls443: config.iceTransportPolicy === "relay" && urls.length > 0 && urls.every(isTls443),
        framesDecoded: video.framesDecoded, bytesReceived: video.bytesReceived };
    }
    return {};
  };
})();
