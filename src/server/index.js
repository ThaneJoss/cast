import { directoryStub, digest, failure, json, publicError, readJson } from "./http.js";
import { directIceServers } from "./turn.js";

export { Directory } from "./directory.js";
export { Room } from "./room.js";

const CHANNEL_ROUTE = /^\/api\/channels\/([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\/(ready|join|answer|playback|heartbeat|leave)$/;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);
    try {
      const origin = request.headers.get("Origin");
      if (origin && origin !== url.origin) throw failure(403, "ORIGIN_DENIED", "请在投屏网站内操作。");
      const path = url.pathname;
      if (request.method === "GET" && path === "/api/channels") {
        return await directoryStub(env).fetch("https://directory/list");
      }
      if (request.method === "GET" && path === "/api/ice") {
        return json({ iceServers: directIceServers });
      }
      const route = CHANNEL_ROUTE.exec(path);
      if (!route && path !== "/api/channels") {
        throw failure(404, "NOT_FOUND", "接口不存在。");
      }
      if (request.method !== "POST") throw failure(405, "METHOD_NOT_ALLOWED", "请求方式有误。");
      const action = route?.[2] ?? "create";
      const id = route?.[1] ?? crypto.randomUUID();
      const body = ["create", "join", "answer", "playback"].includes(action) ? await readJson(request) : {};
      if (action === "create") {
        if (!env.SFU_APP_ID || !env.SFU_APP_SECRET) {
          throw failure(503, "MEDIA_UNAVAILABLE", "媒体服务尚未配置。");
        }
        const limited = await limit(request, env, "create", 12);
        if (!limited.ok) return limited;
      }
      const headers = { "Content-Type": "application/json" };
      if (action === "join") headers["X-Client-Key"] = await clientKey(request, id);
      const authorization = request.headers.get("Authorization");
      if (authorization) headers.Authorization = authorization;
      const room = env.ROOMS.get(env.ROOMS.idFromName(id));
      return await room.fetch(`https://room/${id}/${action}`, {
        method: "POST", headers, body: JSON.stringify(body),
      });
    } catch (error) {
      return publicError(error);
    }
  },
};

function clientKey(request, scope) {
  return digest(`${scope}|${request.headers.get("CF-Connecting-IP") ?? "local"}`);
}

async function limit(request, env, scope, max) {
  const bucket = await clientKey(request, scope);
  return directoryStub(env).fetch("https://directory/limit", {
    method: "POST", body: JSON.stringify({ bucket, limit: max }),
  });
}
