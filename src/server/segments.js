import { badRequest, failure } from "./http.js";
import { maxSegmentBytes, segmentMimes } from "../segment-format.js";

const MAX_AGE = 7500;
const MIN_INTERVAL = 650;
const headers = { "Cache-Control": "private, no-store", "Cross-Origin-Resource-Policy": "same-origin", "X-Content-Type-Options": "nosniff" };
const oversized = () => failure(413, "TOO_LARGE", "兼容画面片段过大。");
export const noDemand = () => failure(409, "NO_FALLBACK_DEMAND", "当前没有接收端使用兼容线路。");

export function fallbackFormat(value, tracks) {
  if (value === undefined) return undefined;
  const expected = tracks.some(track => track.kind === "audio") ? segmentMimes[1] : segmentMimes[0];
  if (value !== expected) throw badRequest();
  return expected;
}

export function fallbackDemand(room, now = Date.now()) {
  return Boolean(room.fallbackMime && room.publisher?.ready && room.publisher.expires > now &&
    room.viewers.some(viewer => (viewer.fallback || viewer.warmUntil > now) && viewer.expires > now));
}

// Each MediaRecorder recording has its own EBML header, track initialization
// and Cluster. A continuation chunk from a still-running recorder cannot start
// playback. Check container boundaries without decoding untrusted media.
function* elements(bytes, start, end, budget) {
  while (start < end) {
    if (--budget.left < 0) throw badRequest();
    let id = 0;
    const idWidth = Math.clz32(bytes[start]) - 23;
    if (idWidth > 4 || start + idWidth >= end) throw badRequest();
    for (let i = 0; i < idWidth; i++) id = id * 256 + bytes[start++];
    const width = Math.clz32(bytes[start]) - 23;
    if (width > 8 || start + width > end) throw badRequest();
    let size = bytes[start++] & (255 >> width);
    let unknown = size === (255 >> width);
    for (let i = 1; i < width; i++) {
      const next = bytes[start++];
      unknown = unknown && next === 255;
      size = size * 256 + next;
    }
    // Live WebM permits unknown length for Segment and Cluster.
    if (unknown && id !== 0x18538067 && id !== 0x1f43b675) throw badRequest();
    const next = unknown ? end : start + size;
    if (next > end) throw badRequest();
    yield { id, start, end: next };
    start = next;
  }
}

function validateRecording(bytes) {
  const budget = { left: 2048 };
  const root = elements(bytes, 0, bytes.length, budget);
  const header = root.next().value;
  if (header?.id !== 0x1a45dfa3 || header.end - header.start > 256) throw badRequest();
  let webm = false;
  for (const e of elements(bytes, header.start, header.end, budget)) {
    if (e.id === 0x4282 && e.end - e.start === 4 && bytes[e.start] === 119 &&
        bytes[e.start + 1] === 101 && bytes[e.start + 2] === 98 && bytes[e.start + 3] === 109) webm = true;
  }
  const segment = root.next().value;
  if (!webm || segment?.id !== 0x18538067 || !root.next().done) throw badRequest();
  let info = false;
  let tracks = false;
  let media = false;
  for (const e of elements(bytes, segment.start, segment.end, budget)) {
    if (e.id === 0x1549a966 && e.start < e.end) info = true;
    if (e.id === 0x1654ae6b) {
      for (const track of elements(bytes, e.start, e.end, budget)) {
        if (track.id === 0xae && track.end > track.start) tracks = true;
      }
    }
    if (e.id === 0x1f43b675) {
      if (!info || !tracks) throw badRequest();
      for (const b of elements(bytes, e.start, e.end, budget)) {
        if ((b.id === 0xa3 || b.id === 0xa0) && b.end - b.start > 4) media = true;
      }
    }
  }
  if (!media) throw badRequest();
}

export async function readSegment(request, signal) {
  if (signal.aborted) throw noDemand();
  const reader = request.body?.getReader();
  if (!reader) throw badRequest();
  const bytes = new Uint8Array(maxSegmentBytes);
  let length = 0;
  let expired = false;
  const cancel = () => { reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(() => {
    expired = true;
    cancel();
  }, 5000);
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (signal.aborted) throw noDemand();
      if (expired) throw failure(408, "UPLOAD_TIMEOUT", "片段上传超时。");
      if (done) break;
      if (length + value.byteLength > maxSegmentBytes) {
        cancel();
        throw oversized();
      }
      bytes.set(value, length);
      length += value.byteLength;
    }
    const recording = bytes.subarray(0, length);
    validateRecording(recording);
    return recording.slice();
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

// The only frame storage is this bounded instance-local buffer. On eviction a
// fresh cursor is generated for the next upload, so a reader can resume live.
export class SegmentBuffer {
  constructor() {
    this.items = [];
    this.reads = new Map();
    this.lastUpload = -Infinity;
  }

  begin(request) {
    if (request.headers.get("Content-Type")?.toLowerCase() !== "video/webm") {
      throw failure(415, "INVALID_MEDIA_TYPE", "兼容线路需要 WebM 片段。");
    }
    if (Number(request.headers.get("Content-Length")) > maxSegmentBytes) throw oversized();
    if (this.upload || Date.now() - this.lastUpload < MIN_INTERVAL) {
      throw failure(429, "SEGMENT_RATE", "片段上传过于频繁。");
    }
    this.lastUpload = Date.now();
    this.upload = new AbortController();
    return this.upload;
  }

  finish(upload, bytes) {
    if (upload !== this.upload) throw noDemand();
    this.items.push({ cursor: crypto.randomUUID(), bytes, at: Date.now() });
    if (this.items.length > 3) this.items.shift();
    this.expire();
  }

  release(upload) {
    if (this.upload === upload) this.upload = undefined;
  }

  clear() {
    clearTimeout(this.timer);
    this.items = [];
    this.reads.clear();
    this.upload?.abort();
    this.upload = undefined;
    this.lastUpload = -Infinity;
  }

  expire() {
    clearTimeout(this.timer);
    const now = Date.now();
    this.items = this.items.filter(item => item.at + MAX_AGE > now);
    if (this.items.length) this.timer = setTimeout(() => this.expire(), this.items[0].at + MAX_AGE - now);
  }

  read(after, key) {
    if (after !== null && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(after)) throw badRequest();
    const now = Date.now();
    for (const [token, group] of this.reads) {
      if (group.until <= now) this.reads.delete(token);
    }
    const group = this.reads.get(key) ?? { until: now + 1000, count: 0 };
    if (++group.count > 10) throw failure(429, "SEGMENT_RATE", "片段读取过于频繁。");
    this.reads.set(key, group);
    this.expire();
    const i = this.items.findIndex(item => item.cursor === after);
    const item = i < 0 ? this.items.at(-1) : this.items[i + 1];
    if (!item) return new Response(null, { status: 204, headers });
    return new Response(item.bytes, {
      headers: { ...headers, "Content-Type": "video/webm", "X-Cast-Cursor": item.cursor },
    });
  }
}
