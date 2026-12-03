const API = "https://rtc.live.cloudflare.com/v1";
const TRACK_NAMES = { video: "screen", audio: "audio" };
// SFU operations can wait five seconds for connectivity. Two cleanup calls
// still fit inside the client's 15-second signaling timeout.
const CLEANUP_TIMEOUT = 6500;

function failure(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

function badDescription() {
  return failure(400, "BAD_REQUEST", "音视频轨道与连接描述不匹配。");
}

function mediaError() {
  return failure(502, "MEDIA_ERROR", "媒体服务未能完成本次连接，请重新连接。");
}

function unconfirmedResponse() {
  return Object.assign(mediaError(), { unconfirmed: true });
}

function unavailable() {
  return failure(503, "MEDIA_UNAVAILABLE", "媒体服务暂时不可用。");
}

async function call(env, method, path, body, { allowExpiredSession = false, timeout = 9000, signal } = {}) {
  if (!env.SFU_APP_ID || !env.SFU_APP_SECRET) throw unavailable();
  const url = `${API}/apps/${encodeURIComponent(env.SFU_APP_ID)}/sessions/${path}`;
  const headers = { Authorization: `Bearer ${env.SFU_APP_SECRET}` };
  if (body !== undefined) headers["Content-Type"] = "application/json";

  let response;
  let data;
  try {
    response = await fetch(url, {
      method,
      headers,
      body: JSON.stringify(body),
      redirect: "manual",
      signal: signal ?? AbortSignal.timeout(timeout),
    });
    data = await response.json();
  } catch {
    // A lost response can follow a successful SFU mutation. Keep any HTTP
    // status we did receive, including when the body was truncated.
    if (!response) throw unconfirmedResponse();
  }
  if (allowExpiredSession && response.status === 410) {
    if (data?.errorCode === "session_error") return null;
    throw unconfirmedResponse();
  }
  // A gateway timeout does not say whether its upstream applied the mutation.
  if ([504, 524].includes(response.status)) throw unconfirmedResponse();
  if ([401, 403, 429, 503].includes(response.status)) throw unavailable();
  if (!response.ok || data?.errorCode) throw mediaError();
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw unconfirmedResponse();
  }
  return data;
}

function validMid(mid) {
  return typeof mid === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(mid);
}

// Validate media sections and direction at the trust boundary. Forward only
// standard description fields and build SFU operations entirely on the server.
function readDescription(description, type, expectedTracks) {
  const sdp = description?.sdp;
  if (description?.type !== type || typeof sdp !== "string" || sdp.length > 65536 || !sdp.startsWith("v=0")) {
    throw badDescription();
  }
  const [, ...sections] = sdp.replaceAll("\r\n", "\n").split(/^m=/m);
  if (sections.length < 1 || sections.length > 2) throw badDescription();

  const tracks = sections.map(section => {
    const kind = section.split(" ", 1)[0];
    const mids = [...section.matchAll(/^a=mid:([^\n]+)$/gm)];
    const directions = [...section.matchAll(/^a=(sendonly|recvonly|inactive|sendrecv)$/gm)];
    const expectedDirection = type === "offer" ? "sendonly" : "recvonly";
    if (!["video", "audio"].includes(kind) || mids.length !== 1 || !validMid(mids[0][1]) ||
        directions.length !== 1 || directions[0][1] !== expectedDirection) {
      throw badDescription();
    }
    return { kind, mid: mids[0][1] };
  });
  if (tracks.filter(track => track.kind === "video").length !== 1 ||
      new Set(tracks.map(track => track.mid)).size !== tracks.length) {
    throw badDescription();
  }
  if (!Array.isArray(expectedTracks) || expectedTracks.length !== tracks.length ||
      !tracks.every(media => expectedTracks.some(t => t?.mid === media.mid && t.kind === media.kind))) {
    throw badDescription();
  }
  return { tracks, sessionDescription: { type, sdp } };
}

export async function createSession(env, signal) {
  const result = await call(env, "POST", "new", undefined, { signal });
  if (typeof result.sessionId !== "string" || !result.sessionId.length) throw mediaError();
  return result.sessionId;
}

export function validatePublication(offer, tracks) {
  return readDescription(offer, "offer", tracks);
}

export async function publish(env, sessionId, publication) {
  const { sessionDescription, tracks } = publication;
  const result = await call(env, "POST", `${encodeURIComponent(sessionId)}/tracks/new`, {
    sessionDescription,
    tracks: tracks.map(({ kind, mid }) => ({ location: "local", mid, trackName: TRACK_NAMES[kind] })),
  });
  return trackResult(result, tracks, "answer");
}

export async function subscribe(env, sessionId, publisherSessionId, sourceTracks, signal) {
  const result = await call(env, "POST", `${encodeURIComponent(sessionId)}/tracks/new`, {
    tracks: sourceTracks.map(({ kind }) => ({
      location: "remote", sessionId: publisherSessionId, kind, trackName: TRACK_NAMES[kind],
    })),
  }, { signal });
  return trackResult(result, sourceTracks, "offer");
}

function trackResult(result, requested, expectedType) {
  const { sessionDescription, tracks } = result;
  if (sessionDescription?.type !== expectedType || typeof sessionDescription.sdp !== "string" ||
      !sessionDescription.sdp.length || !Array.isArray(tracks) || tracks.length !== requested.length) {
    throw mediaError();
  }
  const allocated = requested.map(({ kind, mid }) => {
    const track = tracks.find(t => t?.trackName === TRACK_NAMES[kind]);
    if (!track || track.errorCode || !validMid(track.mid) || (expectedType === "answer" && mid !== track.mid)) {
      throw mediaError();
    }
    return { kind, mid: track.mid };
  });
  if (new Set(allocated.map(t => t.mid)).size !== allocated.length) throw mediaError();
  return { tracks: allocated, sessionDescription: { type: expectedType, sdp: sessionDescription.sdp } };
}

export async function answer(env, sessionId, description, expectedTracks, signal) {
  const { sessionDescription } = readDescription(description, "answer", expectedTracks);
  await call(env, "PUT", `${encodeURIComponent(sessionId)}/renegotiate`, { sessionDescription }, { signal });
}

export async function closeTracks(env, sessionId, tracks) {
  const path = encodeURIComponent(sessionId);
  const needsDiscovery = tracks == null;
  if (needsDiscovery) {
    // A timeout during allocation can leave the caller without assigned mids.
    tracks = await remainingTracks(env, path);
  }
  if (!tracks.length) return;
  const mids = tracks.map(t => t.mid);
  if (!mids.every(validMid)) throw mediaError();

  let result;
  try {
    result = await call(env, "PUT", `${path}/tracks/close`, {
      tracks: mids.map(mid => ({ mid })), force: true,
    }, { allowExpiredSession: true, timeout: CLEANUP_TIMEOUT });
  } catch (error) {
    if (!error.unconfirmed) throw error;
  }
  if (result === null) return; // SFU confirmed that the session has expired.
  const acknowledged = Array.isArray(result?.tracks) ? result.tracks : [];
  const verify = new Set();
  for (const mid of mids) {
    const track = acknowledged.find(t => t?.mid === mid);
    if (!track || track.errorCode === "close_track_error") verify.add(mid);
    else if (track.errorCode) throw mediaError();
  }
  if (!verify.size) return;
  // A cleanup without known mids already queried the session. Its next alarm
  // starts with the same authoritative read, so avoid a third request here.
  if (needsDiscovery) throw mediaError();
  const remaining = await remainingTracks(env, path);
  if (remaining.some(t => verify.has(t.mid))) throw mediaError();
}

async function remainingTracks(env, path) {
  const session = await call(env, "GET", path, undefined, { allowExpiredSession: true, timeout: CLEANUP_TIMEOUT });
  if (session === null) return [];
  if (!Array.isArray(session.tracks) ||
      !session.tracks.every(t => validMid(t?.mid) && ["active", "inactive"].includes(t.status)) ||
      new Set(session.tracks.map(t => t.mid)).size !== session.tracks.length) {
    throw mediaError();
  }
  return session.tracks.filter(t => t.status !== "inactive");
}
