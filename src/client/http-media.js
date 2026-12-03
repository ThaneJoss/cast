import { maxSegmentBytes as maxBytes, segmentMimes } from "../segment-format.js";

export { segmentMimes };
const segmentMs = 1_400;

export function recordingMime(stream) {
  if (typeof MediaRecorder !== "function" || !stream.getVideoTracks().some(track => track.readyState === "live")) return null;
  const mime = stream.getAudioTracks().some(track => track.readyState === "live") ? segmentMimes[1] : segmentMimes[0];
  return MediaRecorder.isTypeSupported?.(mime) ? mime : null;
}

export function canPlaySegments(mime) {
  return segmentMimes.includes(mime) && typeof MediaSource === "function" && Boolean(MediaSource.isTypeSupported?.(mime));
}

// The deadline includes reading the media body. A stalled fetch must not hold
// up newer pictures, teardown or the room's independent heartbeat.
async function transfer(path, token, signal, body) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  if (signal.aborted) cancel();
  else signal.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(cancel, 5_000);
  try {
    const headers = { Authorization: "Bearer " + token };
    if (body) headers["Content-Type"] = "video/webm";
    const response = await fetch(path, {
      method: body ? "POST" : "GET", body, headers, signal: controller.signal,
      mode: "same-origin", redirect: "error", cache: "no-store",
    });
    if (!body && (response.status === 404 || response.status === 410)) {
      const error = await response.json().catch(() => null);
      return { response, ended: error?.code === "CHANNEL_GONE" };
    }
    if (body || response.status !== 200) return { response };
    const size = Number(response.headers.get("Content-Length"));
    if (size > maxBytes) throw new Error("Oversized media segment");
    const bytes = await response.arrayBuffer();
    if (!bytes.byteLength || bytes.byteLength > maxBytes) throw new Error("Invalid media segment");
    return { response, bytes };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
  }
}

export function publishSegments(stream, mime, { url, token, signal }) {
  const controller = new AbortController();
  let recorder;
  let rotateTimer;
  let drawTimer;
  let preview;
  let canvasTrack;
  let input = stream;
  let uploading = false;
  function stop() {
    if (controller.signal.aborted) return;
    controller.abort();
    clearTimeout(rotateTimer);
    clearInterval(drawTimer);
    signal.removeEventListener("abort", stop);
    if (recorder && recorder.state !== "inactive") recorder.stop();
    canvasTrack?.stop();
    if (preview) preview.srcObject = null;
  }

  async function upload(blob) {
    // Keep at most one upload in flight. The next complete recording starts
    // with its own initialization and keyframe even if a slow upload drops one.
    if (controller.signal.aborted || uploading || !blob.size || blob.size > maxBytes) return;
    uploading = true;
    try {
      await transfer(url + "/segment", token, controller.signal, blob);
    } catch {
      // The next independent segment retries delivery while the room has demand.
    } finally {
      uploading = false;
    }
  }

  function record() {
    if (controller.signal.aborted) return;
    try {
      const current = new MediaRecorder(input, { mimeType: mime, videoBitsPerSecond: 900_000, audioBitsPerSecond: 64_000 });
      recorder = current;
      // A timeslice normally starts mid-WebM. Stopping this short recording
      // instead makes each upload playable on its own for late joiners.
      const parts = [];
      let encoderFailed = false;
      current.onerror = () => { encoderFailed = true; };
      current.ondataavailable = event => { if (event.data.size) parts.push(event.data); };
      current.onstop = () => {
        clearTimeout(rotateTimer);
        if (controller.signal.aborted) return;
        if (encoderFailed) rotateTimer = setTimeout(record, segmentMs);
        else {
          upload(new Blob(parts, { type: "video/webm" }));
          record();
        }
      };
      current.start();
      rotateTimer = setTimeout(() => {
        if (current.state === "recording") current.stop();
      }, segmentMs);
    } catch {
      // The source may have ended or the encoder may be temporarily occupied.
      rotateTimer = setTimeout(record, segmentMs);
    }
  }

  async function prepareInput() {
    // A static, silent screen can produce one zero-duration frame per recording.
    // Sampling the last screen image gives even a stationary slide a timeline.
    if (typeof HTMLCanvasElement === "function" && HTMLCanvasElement.prototype.captureStream) {
      try {
        preview = document.createElement("video");
        preview.muted = preview.playsInline = true;
        preview.srcObject = stream;
        await preview.play();
        if (controller.signal.aborted) return;
        const canvas = document.createElement("canvas");
        const painter = canvas.getContext("2d", { alpha: false });
        const draw = () => {
          const width = preview.videoWidth;
          const height = preview.videoHeight;
          if (!width || !height || preview.readyState < 2) return;
          const scale = Math.min(1, 1280 / width, 720 / height);
          const w = Math.max(2, 2 * Math.round(width * scale / 2));
          const h = Math.max(2, 2 * Math.round(height * scale / 2));
          if (canvas.width !== w || canvas.height !== h) {
            canvas.width = w;
            canvas.height = h;
          }
          painter.drawImage(preview, 0, 0, w, h);
        };
        draw();
        const sampled = canvas.captureStream(12);
        [canvasTrack] = sampled.getVideoTracks();
        for (const audio of stream.getAudioTracks()) {
          if (audio.readyState === "live") sampled.addTrack(audio);
        }
        input = sampled;
        drawTimer = setInterval(draw, 1000 / 12);
      } catch {
        // Capture remains available directly on engines without canvas sampling.
        if (preview) preview.srcObject = null;
      }
    }
    record();
  }

  if (signal.aborted) stop();
  else {
    signal.addEventListener("abort", stop, { once: true });
    prepareInput();
  }
  return stop;
}

function changeBuffer(buffer, signal, change) {
  return new Promise((resolve, reject) => {
    function finish(event) {
      buffer.removeEventListener("updateend", finish);
      buffer.removeEventListener("error", finish);
      signal.removeEventListener("abort", finish);
      if (event?.type === "updateend") resolve();
      else reject(new Error("Source buffer update interrupted"));
    }
    buffer.addEventListener("updateend", finish);
    buffer.addEventListener("error", finish);
    signal.addEventListener("abort", finish, { once: true });
    try {
      if (signal.aborted) finish();
      else change();
    } catch {
      finish();
    }
  });
}

export function playSegments(video, { url, token, mime, signal }, { onFailure, onEnded, onDecoderStall, onDecoderResume }) {
  const controller = new AbortController();
  const source = new MediaSource();
  const objectUrl = URL.createObjectURL(source);
  let buffer;
  let cursor = "";
  let timer;
  let watchdog;
  let appended = false;
  let played = false;
  let lastDecoded = 0;
  let lastTime = 0;
  let lastProgress = Date.now();
  let lastMotion = lastProgress;
  let wakeTarget;
  let networkErrorAt;

  function stop() {
    if (controller.signal.aborted) return;
    controller.abort();
    clearTimeout(timer);
    clearInterval(watchdog);
    signal.removeEventListener("abort", stop);
    source.removeEventListener("sourceopen", open);
    source.removeEventListener("sourceclose", decodeError);
    video.removeEventListener("error", decodeError);
    video.removeEventListener("waiting", bridgeGap);
    if (video.getAttribute("src") === objectUrl) {
      video.removeAttribute("src");
      video.load();
    }
    URL.revokeObjectURL(objectUrl);
  }

  function fail(reason) {
    if (controller.signal.aborted) return;
    stop();
    onFailure(reason);
  }
  function decodeError() { fail("decode"); }

  function bridgeGap() {
    // Separate recordings can have small audio/video start or end offsets.
    // Chromium 75 stops just before such a buffered range ends and won't enter
    // the next range without a seek, even when it has already decoded data.
    if (video.paused || video.seeking || video.readyState > 2) return;
    const ranges = video.buffered;
    for (let i = 0; i < (ranges?.length || 0); i++) {
      const start = ranges.start(i);
      if (start > video.currentTime && (i === 0 || video.currentTime >= ranges.end(i - 1) - 0.2)) {
        video.currentTime = Math.min(start + 0.015, ranges.end(i));
        return;
      }
    }
  }

  function bufferedAhead() {
    const ranges = video.buffered;
    for (let i = 0; i < (ranges?.length || 0); i++) {
      if (ranges.start(i) <= video.currentTime && video.currentTime < ranges.end(i)) {
        return ranges.end(i) - video.currentTime;
      }
    }
    return 0;
  }

  function checkPlayback() {
    const now = Date.now();
    bridgeGap();
    if (appended && video.paused) {
      // A viewer can wait as long as necessary for the browser's Play gesture.
      lastMotion = lastProgress = now;
      return;
    }
    const decoded = video.webkitDecodedFrameCount ?? video.getVideoPlaybackQuality?.().totalVideoFrames;
    const clockAdvanced = video.currentTime > lastTime + 0.02;
    const progressed = decoded === undefined ? clockAdvanced : decoded > lastDecoded;
    if (clockAdvanced || progressed) lastMotion = now;
    if (progressed && video.videoWidth && video.readyState >= 2) {
      played = true;
      lastProgress = now;
    }
    if (wakeTarget !== undefined && clockAdvanced && progressed && !video.seeking && video.currentTime > wakeTarget + 0.04) {
      wakeTarget = undefined;
      onDecoderResume?.();
    }
    // Old Chromium can remain at HAVE_CURRENT_DATA with seconds of continuous
    // media ahead. Wake the decoder once, only after both its frame count and
    // its playback clock have stopped. Seeking isn't itself proof of recovery.
    if (played && wakeTarget === undefined && now - lastMotion >= 800 &&
        !video.paused && !video.seeking && video.readyState === 2 && bufferedAhead() >= 0.6) {
      wakeTarget = video.currentTime + 0.1;
      video.currentTime = wakeTarget;
      onDecoderStall?.();
    }
    lastTime = video.currentTime;
    lastDecoded = decoded || 0;
    if (now - lastProgress >= (played ? 12_000 : 18_000)) {
      fail(networkErrorAt !== undefined ? "network" : played ? "stalled" : "startup_timeout");
    }
  }

  async function poll() {
    let result;
    const path = url + "/segment" + (cursor ? "?after=" + encodeURIComponent(cursor) : "");
    try {
      result = await transfer(path, token, controller.signal);
    } catch {
      if (controller.signal.aborted) return;
    }
    if (controller.signal.aborted) return;
    const response = result?.response;
    if (result?.ended) {
      stop();
      onEnded?.();
      return;
    }
    if (response && [401, 403, 404, 410].includes(response.status)) return fail("network");
    if (!response?.ok) {
      networkErrorAt ??= Date.now();
      if (Date.now() - networkErrorAt >= 12_000) return fail("network");
    } else {
      networkErrorAt = undefined;
      if (response.status === 200) {
        const next = response.headers.get("X-Cast-Cursor");
        if (!next || next.length > 128) return fail("decode");
        if (cursor !== next) {
          try {
            const ranges = buffer.buffered;
            if (ranges.length) {
              const liveEnd = ranges.end(ranges.length - 1);
              // Bound memory while paused and keep a slow receiver near live.
              if (liveEnd - video.currentTime > 4) video.currentTime = liveEnd - 1;
              if (liveEnd - ranges.start(0) > 10) {
                await changeBuffer(buffer, controller.signal, () => buffer.remove(0, liveEnd - 5));
              }
              // The recorder restarts its clock for each file. Continue at the
              // common audio/video end, even if the last video sample ran longer.
              buffer.timestampOffset = liveEnd;
            }
            await changeBuffer(buffer, controller.signal, () => buffer.appendBuffer(result.bytes));
            appended = true;
            cursor = next;
            bridgeGap();
          } catch {
            return decodeError();
          }
        }
      }
    }
    if (!controller.signal.aborted) {
      let delay = response?.status === 200 ? 800 : 550;
      if (response?.status === 204 && appended && !video.paused && Date.now() - lastProgress < 3_000 && bufferedAhead() < 1) {
        delay = 240;
      }
      timer = setTimeout(poll, delay);
    }
  }

  function open() {
    try {
      buffer = source.addSourceBuffer(mime);
      buffer.mode = "sequence";
      poll();
    } catch {
      decodeError();
    }
  }
  if (signal.aborted) stop();
  else {
    signal.addEventListener("abort", stop, { once: true });
    source.addEventListener("sourceopen", open, { once: true });
    source.addEventListener("sourceclose", decodeError);
    video.addEventListener("error", decodeError);
    video.addEventListener("waiting", bridgeGap);
    watchdog = setInterval(checkPlayback, 250);
    video.srcObject = null;
    video.src = objectUrl;
  }
  return stop;
}
