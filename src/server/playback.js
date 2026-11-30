import { badRequest } from "./http.js";

// Only finite browser states reach observability. SDP, device identifiers,
// candidate addresses and arbitrary client text have no representation here.
const values = {
  event: ["transport", "first-frame", "no-frame", "needs-play", "fullscreen", "failure"],
  step: ["configure", "offer", "answer", "connect", "play"],
  ice: ["new", "checking", "connected", "completed", "disconnected", "failed", "closed"],
  connection: ["new", "connecting", "connected", "disconnected", "failed", "closed"],
  candidate: ["host", "srflx", "prflx", "relay"],
  relayProtocol: ["udp", "tcp", "tls"],
  received: [true, false],
  decoded: [true, false],
};

export function playbackReport(input) {
  if (!values.event.includes(input.event)) throw badRequest();
  const report = {};
  for (const [key, value] of Object.entries(input)) {
    if (!Object.hasOwn(values, key) || !values[key].includes(value)) throw badRequest();
    report[key] = value;
  }
  return report;
}
