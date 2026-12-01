// A still screen may present its only frame while playback is paused. Keep that
// observation until play() succeeds, without waiting for a second frame.
export function observeFirstFrame(video, onFrame) {
  if (typeof video.requestVideoFrameCallback !== "function") {
    throw new Error("此浏览器不支持视频帧显示检测，请使用新版浏览器观看。");
  }
  let submitted = false;
  let stopped = false;
  let callback = video.requestVideoFrameCallback(() => {
    callback = undefined;
    submitted = true;
    check();
  });

  function check() {
    if (stopped || !submitted || video.paused) return;
    cancel();
    onFrame();
  }

  function cancel() {
    stopped = true;
    video.removeEventListener("playing", check);
    if (callback !== undefined) {
      video.cancelVideoFrameCallback(callback);
      callback = undefined;
    }
  }

  video.addEventListener("playing", check);
  return { check, cancel };
}

export function releaseFullscreen(viewer) {
  const doc = viewer.ownerDocument;
  if (doc.fullscreenElement === viewer) {
    // The recovery controls live inside the viewer even if the host denies exit.
    doc.exitFullscreen().catch(() => {});
  }
}
