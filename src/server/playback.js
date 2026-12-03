import { badRequest } from "./http.js";
import { FIRST_FRAME_DEADLINE_MS } from "../startup-timing.js";

// Only finite browser states reach observability. SDP, device identifiers,
// candidate addresses and arbitrary client text have no representation here.
const unavailableReasons = ["fallback_setup_failed", "rtc_exhausted"];
const values = {
  event: ["transport", "first-frame", "no-frame", "needs-play", "fullscreen", "failure", "path-switch", "play-requested", "unavailable",
    "decoder-stalled", "decoder-resumed", "startup-timeout"],
  step: ["configure", "offer", "answer", "connect", "play"],
  path: ["webrtc", "https"],
  reason: ["ice_failed", "disconnected", "no_candidates", "first_frame_timeout", "sfu_unavailable",
    "startup_timeout", "needs_play", "stalled", "decode", "network", "transport", "no_frame", "switch", "download", "unsupported", ...unavailableReasons],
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
  if (input.event === "startup-timeout") {
    if (!values.path.includes(input.path) || ![undefined, "needs_play", "first_frame_timeout"].includes(input.reason)) throw badRequest();
  } else if (input.reason === "needs_play") {
    throw badRequest();
  }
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

const timeoutReasons = ["stalled", "startup_timeout", "first_frame_timeout", "no_frame"];
const terminalReasons = ["download", "decode", "network", "unsupported", ...timeoutReasons];
// Request-local records stay outside the persisted room. Emit them only after
// storage has committed their deduplication markers.
const pendingLogs = new WeakMap();

export function startPlaybackHealth(startedAt) {
  return { seatId: crypto.randomUUID(), startedAt, authorizedAt: Date.now(), deadline: startedAt + FIRST_FRAME_DEADLINE_MS,
    path: "webrtc", step: "configure", seen: [], waitingForPlay: false, hadProblem: false };
}

function queue(room, health, now, severity, stage, details = {}) {
  const logs = pendingLogs.get(room) ?? [];
  logs.push({ message: "viewer_experience", severity, stage, seatId: health.seatId,
    startedAt: health.startedAt, authorizedAt: health.authorizedAt,
    elapsedMs: health.startedAt === null ? null : Math.max(0, now - health.startedAt),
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

function hadFirstFrame(health) {
  return health.seen.includes("webrtc:first-frame") || health.seen.includes("https:first-frame");
}

function startupTimeout(room, health, now, source, report) {
  if (health.seen.includes("watchdog") || health.seen.includes("unavailable") ||
      health.seen.includes("https:failure:final")) return false;
  health.seen.push("watchdog");
  health.deadline = null;
  const alreadyRecovered = hadFirstFrame(health);
  if (!alreadyRecovered) health.hadProblem = true;
  const details = { source, reason: "first_frame_unconfirmed", thresholdMs: FIRST_FRAME_DEADLINE_MS };
  if (health.waitingForPlay || report?.reason === "needs_play") details.waitingForPlay = true;
  if (report) {
    details.reportedPath = report.path;
    if (report.step) details.reportedStep = report.step;
  }
  // The click precedes the request at the server. Its delayed diagnostic can
  // describe a real timeout even if the server already confirmed a later frame.
  if (alreadyRecovered) {
    details.alreadyRecovered = true;
    if (health.firstFrameAt != null) details.firstFrameAt = health.firstFrameAt;
  }
  queue(room, health, now, "critical", "watchdog", details);
  return true;
}

export function checkPlayback(room, now, viewers = room.viewers, timeoutReport) {
  let changed = false;
  for (const { playbackHealth: health } of viewers) {
    if (!health) continue;
    if (health.startedAt === undefined) {
      // The previous schema started at admission and could suspend its 15s
      // alarm for autoplay. Recompute only open seats with a known timestamp.
      changed = true;
      health.startedAt = health.authorizedAt;
      const finished = hadFirstFrame(health) || health.seen.includes("watchdog") ||
        health.seen.includes("unavailable") || health.seen.includes("https:failure:final");
      health.deadline = finished || health.startedAt === null ? null : health.startedAt + FIRST_FRAME_DEADLINE_MS;
    }
    if (!health.seen.includes("authorized") && health.authorizedAt !== null) {
      changed = true;
      health.seen.push("authorized");
      queue(room, health, health.authorizedAt, "info", "authorized");
    }
    if (health.deadline !== null && health.deadline <= now) {
      changed = true;
      health.deadline = null;
      startupTimeout(room, health, now, "server", timeoutReport);
    }
  }
  return changed;
}

export function recordPlayback(room, viewer, report, now) {
  if (report.path === "https" && !viewer.fallback) throw badRequest();
  // Older active seats lack an admission timestamp. Keep their existing event
  // history without starting a fictitious deadline or fabricating a duration.
  if (!viewer.playbackHealth) {
    viewer.playbackHealth = { ...startPlaybackHealth(now), startedAt: null, authorizedAt: null, deadline: null,
      seen: (viewer.playbackEvents ?? []).map(event => "webrtc:" + event) };
  }
  const health = viewer.playbackHealth;
  const { event, path = "webrtc", step, reason, ...facts } = report;
  // If a prompt arrives just as the alarm falls due, save the prompt before
  // checking the deadline so the timeout includes the missing user gesture.
  if (event === "startup-timeout") {
    const checked = checkPlayback(room, now, [viewer], report);
    return startupTimeout(room, health, now, "client", report) || checked;
  }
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
      health.firstFrameAt ??= now;
      health.awaitingRecovery = false;
      health.deadline = null;
      health.waitingForPlay = false;
      if (health.hadProblem || changedPath) stage = "recovered";
      break;
    case "needs-play":
      health.waitingForPlay = true;
      break;
    case "play-requested":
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
