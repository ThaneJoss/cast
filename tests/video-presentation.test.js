import assert from "node:assert/strict";
import test from "node:test";
import { observeFirstFrame } from "#browser/video-presentation.js";

function videoFixture() {
  const video = new EventTarget();
  video.paused = true;
  video.readyState = 2;
  video.videoWidth = 640;
  const callbacks = new Map();
  let nextId = 0;
  video.requestVideoFrameCallback = callback => {
    const id = nextId++;
    callbacks.set(id, callback);
    return id;
  };
  video.cancelVideoFrameCallback = id => callbacks.delete(id);
  return { video, callbacks };
}

test("a still frame submitted before playback is allowed survives a manual play retry", () => {
  const { video, callbacks } = videoFixture();
  let reports = 0;
  const observer = observeFirstFrame(video, () => { reports++; });
  callbacks.get(0)();
  observer.check();
  assert.equal(reports, 0);

  video.paused = false;
  video.dispatchEvent(new Event("playing"));
  observer.check();
  assert.equal(reports, 1);
});

test("a cancelled presentation cannot report a queued frame on the next connection", () => {
  const { video, callbacks } = videoFixture();
  let reports = 0;
  const previous = observeFirstFrame(video, () => assert.fail("stale frame"));
  const queued = callbacks.get(0);
  previous.cancel();
  previous.cancel();
  assert.equal(callbacks.size, 0);

  const current = observeFirstFrame(video, () => { reports++; });
  video.paused = false;
  queued();
  previous.check();
  assert.equal(reports, 0);
  callbacks.get(1)();
  current.check();
  assert.equal(reports, 1);
});
