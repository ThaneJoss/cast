import { directoryStub } from "./http.js";

const STUN = { urls: ["stun:stun.cloudflare.com:3478"] };
const TTL_SECONDS = 4 * 60 * 60;
const TURN_URLS = new Set([
  "turn:turn.cloudflare.com:3478?transport=udp",
  "turn:turn.cloudflare.com:443?transport=udp",
  "turn:turn.cloudflare.com:3478?transport=tcp",
  "turn:turn.cloudflare.com:80?transport=tcp",
  "turns:turn.cloudflare.com:5349?transport=tcp",
  "turns:turn.cloudflare.com:443?transport=tcp",
]);

function directOnly(reason) {
  if (reason) console.warn("turn_fallback", reason);
  return { iceServers: [STUN], grant: null };
}

function credentialsEndpoint(env) {
  return `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(env.TURN_KEY_ID)}/credentials`;
}

async function withinBudget(env, bucket, limit) {
  const response = await directoryStub(env).fetch("https://directory/limit", {
    method: "POST", body: JSON.stringify({ bucket, limit }),
  });
  return response.ok;
}

export async function viewerIceServers(env, roomId) {
  if (!env.TURN_KEY_ID || !env.TURN_KEY_SECRET) return directOnly();
  try {
    // Charge the room first so a single room cannot exhaust every room's budget.
    if (!await withinBudget(env, "turn:room:" + roomId, 10) ||
        !await withinBudget(env, "turn:application", 60)) return directOnly("rate_limit");
    const response = await fetch(credentialsEndpoint(env) + "/generate-ice-servers", {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(3000),
      headers: { Authorization: "Bearer " + env.TURN_KEY_SECRET, "Content-Type": "application/json" },
      body: JSON.stringify({ ttl: TTL_SECONDS }),
    });
    if (!response.ok) return directOnly("issuer_rejected");
    const { iceServers } = await response.json();
    if (!Array.isArray(iceServers)) return directOnly("invalid_response");
    // Cloudflare issues one credential per request and can split its URLs across entries.
    // Older browsers stall gathering on port 53 and reject unsupported URI schemes.
    let relay;
    for (const server of iceServers) {
      if (typeof server?.username !== "string" || !server.username ||
          typeof server.credential !== "string" || !server.credential) continue;
      if (relay && (server.username !== relay.username || server.credential !== relay.credential)) continue;
      const rawUrls = Array.isArray(server.urls) ? server.urls : [server.urls];
      const urls = rawUrls.filter(url => TURN_URLS.has(url));
      if (!urls.length) continue;
      relay ??= { urls: [], username: server.username, credential: server.credential };
      relay.urls.push(...urls);
    }
    if (!relay) return directOnly("invalid_response");
    relay.urls = [...new Set(relay.urls)];
    // Only the username needed for revocation is stored. The password goes straight to the viewer.
    return {
      iceServers: [STUN, relay],
      grant: { username: relay.username, expires: Date.now() + TTL_SECONDS * 1000 },
    };
  } catch {
    return directOnly("issuer_unavailable");
  }
}

export async function revokeViewerGrant(env, grant) {
  if (!grant || grant.expires <= Date.now()) return true;
  if (!env.TURN_KEY_ID || !env.TURN_KEY_SECRET) return false;
  try {
    const response = await fetch(credentialsEndpoint(env) + "/" + encodeURIComponent(grant.username) + "/revoke", {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(3000),
      headers: { Authorization: "Bearer " + env.TURN_KEY_SECRET },
    });
    return response.ok || response.status === 404 || response.status === 410;
  } catch {
    console.warn("turn_revocation", "issuer_unavailable");
    return false;
  }
}
