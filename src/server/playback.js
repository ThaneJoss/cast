import { badRequest } from "./http.js";

// Only finite browser states reach observability. SDP, device identifiers,
// candidate addresses and arbitrary client text have no representation here.
const unavailableReasons = ["fallback_setup_failed", "rtc_exhausted"];
const values = {
  event: ["transport", "first-frame", "no-frame", "needs-play", "fullscreen", "failure", "path-switch", "play-requested", "unavailable",
    "decoder-stalled", "decoder-resumed"],
  step: ["configure", "offer", "answer", "connect", "play"],
  path: ["webrtc", "https"],
  reason: ["ice_failed", "disconnected", "no_candidates", "first_frame_timeout", "sfu_unavailable",
    "startup_timeout", "stalled", "decode", "network", "transport", "no_frame", "switch", "download", "unsupported", ...unavailableReasons],
  ice: ["new", "checking", "connected", "completed", "disconnected", "failed", "closed"],
  connection: ["new", "connecting", "connected", "disconnected", "failed", "closed"],
  candidate: ["host", "srflx", "prflx", "relay"],
  relayProtocol: ["udp", "tcp", "tls"],
  received: [true, false],
  decoded: [true, false],
};

export function playbackReport(input) {
  if (!values.event.includes(input?.event)) throw badRequest();
  if (input.event === "path-switch" && input.path !== "https") throw badRequest();
  if (input.event === "decoder-stalled" && (input.path !== "https" || input.reason !== "stalled")) throw badRequest();
  if (input.event === "decoder-resumed" && (input.path !== "https" || input.reason !== undefined)) throw badRequest();
  if (input.event === "unavailable") {
    if (input.path !== "webrtc" || !unavailableReasons.includes(input.reason)) throw badRequest();
  } else if (unavailableReasons.includes(input.reason)) {
    throw badRequest();
  }
  const report = {};
  for (const [key, value] of Object.entries(input)) {
    if (!Object.hasOwn(values, key) || !values[key].includes(value)) throw badRequest();
    report[key] = value;
  }
  return report;
}

const FIRST_FRAME_MS = 15_000;
const timeoutReasons = ["stalled", "startup_timeout", "first_frame_timeout", "no_frame"];
const terminalReasons = ["download", "decode", "network", "unsupported", ...timeoutReasons];
// Request-local records stay outside the persisted room. Emit them only after
// storage has committed their deduplication markers.
const pendingLogs = new WeakMap();

export function startPlaybackHealth(now) {
  return { seatId: crypto.randomUUID(), authorizedAt: now, deadline: now + FIRST_FRAME_MS,
    path: "webrtc", step: "configure", seen: [], waitingForPlay: false, hadProblem: false };
}

function queue(room, health, now, severity, stage, details = {}) {
  const logs = pendingLogs.get(room) ?? [];
  logs.push({ message: "viewer_experience", severity, stage, seatId: health.seatId,
    authorizedAt: health.authorizedAt, elapsedMs: health.authorizedAt === null ? null : Math.max(0, now - health.authorizedAt),
    path: health.path, step: health.step, ...details });
  pendingLogs.set(room, logs);
}

export function emitPlaybackLogs(room) {
  const logs = pendingLogs.get(room) ?? [];
  pendingLogs.delete(room);
  for (const log of logs) {
    if (log.severity === "critical") console.error(log);
    else if (log.severity === "warning") console.warn(log);
    else console.info(log);
  }
}

export function checkPlayback(room, now, viewers = room.viewers) {
  let changed = false;
  for (const { playbackHealth: health } of viewers) {
    if (!health) continue;
    if (!health.seen.includes("authorized") && health.authorizedAt !== null) {
      changed = true;
      health.seen.push("authorized");
      queue(room, health, health.authorizedAt, "info", "authorized");
    }
    if (health.deadline !== null && health.deadline <= now) {
      changed = true;
      health.deadline = null;
      if (!health.seen.includes("watchdog")) {
        health.seen.push("watchdog");
        health.hadProblem = true;
        queue(room, health, now, "critical", "watchdog", { reason: "first_frame_unconfirmed" });
      }
    }
  }
  return changed;
}

export function recordPlayback(room, viewer, report, now) {
  if (report.path === "https" && !viewer.fallback) throw badRequest();
  // Older active seats lack an admission timestamp. Keep their existing event
  // history without starting a fictitious deadline or fabricating a duration.
  if (!viewer.playbackHealth) {
    viewer.playbackHealth = { ...startPlaybackHealth(now), authorizedAt: null, deadline: null,
      seen: (viewer.playbackEvents ?? []).map(event => "webrtc:" + event) };
  }
  const health = viewer.playbackHealth;
  const { event, path = "webrtc", step, reason, ...facts } = report;
  // The alarm may be delayed until a viewer request wakes this object. An
  // autoplay prompt suspends the clock; a late first frame confirms recovery.
  const checked = event !== "needs-play" && checkPlayback(room, now, [viewer]);
  if (event === "decoder-resumed" && !health.seen.includes("https:decoder-stalled")) return checked;
  if (event === "unavailable") {
    // A lost activation response can leave the server on HTTPS while the
    // receiver still sees WebRTC. A frame on HTTPS supersedes that old report.
    if (health.seen.includes(event) || (health.path === "https" &&
        (reason !== "fallback_setup_failed" || health.seen.includes("https:first-frame")))) return checked;
    health.seen.push(event);
    health.hadProblem = true;
    health.awaitingRecovery = true;
    health.deadline = null;
    queue(room, health, now, "critical", event, {
      ...facts, reason, step: step ?? health.step, source: "client", reportedPath: path,
    });
    return true;
  }
  const terminal = path === "https" && event === "failure" && terminalReasons.includes(reason);
  const key = path + ":" + event + (terminal ? ":final" : "");
  if (health.path === "https" && path === "webrtc") {
    // RTC stats can arrive after the server already accepted the HTTPS switch.
    // Keep the primary cause, but never let a stale first frame end the watchdog.
    if (event !== "failure" || health.seen.includes(key)) return checked;
    health.seen.push(key);
    queue(room, health, now, "warning", event, { ...facts, path, step, reason });
    return true;
  }
  if (health.waitingForPlay && path === health.path && timeoutReasons.includes(reason)) return checked;
  const repeated = health.seen.includes(key);
  const confirmsRecovery = event === "first-frame" && health.awaitingRecovery;
  if (repeated) {
    const promptChanged = (event === "needs-play" && !health.waitingForPlay) ||
      (event === "play-requested" && health.waitingForPlay);
    if (!promptChanged && !confirmsRecovery) return checked;
  } else {
    health.seen.push(key);
  }
  const changedPath = health.path !== path;
  if (changedPath) {
    health.path = path;
    if (health.authorizedAt !== null && !health.seen.includes("watchdog") &&
        (health.seen.includes("webrtc:first-frame") || health.waitingForPlay)) {
      health.deadline = now + FIRST_FRAME_MS;
    }
    health.waitingForPlay = false;
  }
  if (step) health.step = step;
  const details = reason ? { ...facts, reason } : facts;
  let severity = "info";
  let stage = event;
  switch (event) {
    case "decoder-stalled":
      severity = "warning";
      break;
    case "first-frame":
      health.awaitingRecovery = false;
      health.deadline = null;
      health.waitingForPlay = false;
      if (health.hadProblem || changedPath) stage = "recovered";
      break;
    case "needs-play":
      health.waitingForPlay = true;
      health.deadline = null;
      break;
    case "play-requested":
      if (health.waitingForPlay && health.authorizedAt !== null && !health.seen.includes("watchdog") &&
          !health.seen.includes(path + ":first-frame")) {
        health.deadline = now + FIRST_FRAME_MS;
      }
      health.waitingForPlay = false;
      break;
    case "no-frame":
    case "path-switch":
    case "failure":
      health.hadProblem = true;
      if (terminal) {
        health.awaitingRecovery = true;
        severity = "critical";
        health.deadline = null;
      } else {
        severity = "warning";
      }
      break;
  }
  if (!repeated || confirmsRecovery) queue(room, health, now, severity, stage, details);
  return true;
}
