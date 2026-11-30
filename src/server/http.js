export const LEASE_MS = 60_000;
export const MAX_VIEWERS = 5;

export function failure(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

export function json(value, status = 200) {
  return Response.json(value, {
    status,
    headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
  });
}

export function publicError(error) {
  if (Number.isInteger(error?.status) && typeof error.code === "string" && error.status >= 400 && error.status <= 599) {
    return json({ error: error.message, code: error.code }, error.status);
  }
  console.error("Unexpected channel service error", error?.name);
  return json({ error: "通道服务暂时不可用，请稍后重试。", code: "SERVICE_UNAVAILABLE" }, 503);
}

export function badRequest() {
  return failure(400, "BAD_REQUEST", "请求格式有误，请重新连接。");
}

export function rateLimited() {
  return failure(429, "RATE_LIMITED", "尝试次数过多，请一分钟后再试。");
}

export async function readJson(request) {
  const maxBytes = 96 * 1024;
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get("Content-Type") ?? "")) throw badRequest();
  const reader = request.body?.getReader();
  if (!reader) throw badRequest();
  let size = 0;
  let body = "";
  const decoder = new TextDecoder();
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw failure(413, "TOO_LARGE", "请求内容过大。");
    }
    body += decoder.decode(value, { stream: true });
  }
  try {
    const data = JSON.parse(body + decoder.decode());
    if (data && typeof data === "object" && !Array.isArray(data)) return data;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  throw badRequest();
}

export async function digest(value) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, "0")).join("");
}

export function directoryStub(env) {
  return env.DIRECTORY.get(env.DIRECTORY.idFromName("live"));
}
