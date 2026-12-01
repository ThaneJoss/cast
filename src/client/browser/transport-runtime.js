// Current Chrome and Edge report aggregate ICE/DTLS changes as events.
export const connectionCheckInterval = 0;

export function isTransportConnected(peer) {
  return peer.connectionState === "connected";
}

export function isInboundVideo(row) {
  return row.type === "inbound-rtp" && row.kind === "video";
}

export async function withRequestDeadline(signal, milliseconds, run) {
  signal?.throwIfAborted();
  const timeout = AbortSignal.timeout(milliseconds);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    const result = await run(combined);
    // Body readers can absorb an abort while handling invalid JSON.
    combined.throwIfAborted();
    return result;
  } catch (cause) {
    signal?.throwIfAborted();
    if (timeout.aborted) throw new Error("服务响应超时，请重试。");
    throw cause;
  }
}
