export const directIceServers = [{ urls: ["stun:stun.cloudflare.com:3478"] }];

function credentialsEndpoint(env) {
  return `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(env.TURN_KEY_ID)}/credentials`;
}

// Rooms created by earlier versions can still hold grants that need revocation.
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
