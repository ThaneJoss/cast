"""Offline HTTPS playback cases for viewer-ui.py. Only the signaling and HTTP endpoints are fixtures."""
from base64 import b64decode
from contextlib import nullcontext
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import TimeoutError as PlaywrightTimeoutError, expect


MIME = "video/webm;codecs=vp8,opus"
DIAGNOSTIC_ID = "a59cb83c-41a9-4167-a629-ed79dd56b614"
CURSORS = ("10000000-0000-4000-8000-000000000001", "10000000-0000-4000-8000-000000000002")
# Record each color and tone as a separate, independently playable WebM. No
# installed codecs, binary test data or screen/microphone permission are needed.
RECORDER = """async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 160; canvas.height = 90;
    const paint = canvas.getContext('2d');
    const audio = new AudioContext();
    await audio.resume();
    const output = audio.createMediaStreamDestination();
    const tone = audio.createOscillator();
    const gain = audio.createGain();
    gain.gain.value = 0.2;
    tone.connect(gain); gain.connect(output); tone.start();
    const stream = canvas.captureStream(12);
    stream.addTrack(output.stream.getAudioTracks()[0]);
    const segments = [];
    try {
        for (const [color, hz] of [['red', 440], ['lime', 880]]) {
            tone.frequency.value = hz;
            paint.fillStyle = color;
            const frame = () => paint.fillRect(0, 0, canvas.width, canvas.height);
            frame();
            const timer = setInterval(frame, 60);
            const rec = new MediaRecorder(stream, {mimeType: 'video/webm;codecs=vp8,opus'});
            const blob = new Promise((resolve, reject) => {
                rec.ondataavailable = e => resolve(e.data);
                rec.onerror = reject;
            });
            rec.start();
            await new Promise(resolve => setTimeout(resolve, 1400));
            rec.stop(); clearInterval(timer);
            const bytes = new Uint8Array(await (await blob).arrayBuffer());
            segments.push(btoa(Array.from(bytes, b => String.fromCharCode(b)).join('')));
        }
        return segments;
    } finally {
        stream.getTracks().forEach(t => t.stop()); tone.stop(); await audio.close();
    }
}"""


def record_segments(browser):
    page = browser.new_page()
    try:
        page.route("**/*", lambda r: r.fulfill(content_type="text/html", body="<button>Record</button>"))
        page.goto("https://cast.test")
        page.evaluate("document.querySelector('button').onclick = () => { window.recorded = (" + RECORDER + ")() }")
        page.get_by_role("button").click()
        return [b64decode(segment) for segment in page.evaluate("window.recorded")]
    finally:
        page.close()


# Samples the actual media element after the production MSE player attaches. The
# two matching color/tone pairs distinguish successive decoded recordings from
# a frozen frame, a continuing WebRTC track or an audio track containing silence.
OBSERVE = """() => {
    const video = document.querySelector('#viewer video');
    document.querySelector('form.join-panel').addEventListener('submit', () => {
        const ac = new AudioContext();
        ac.resume();
        const analyser = ac.createAnalyser();
        analyser.fftSize = 2048;
        ac.createMediaElementSource(video).connect(analyser);
        analyser.connect(ac.destination);
        const freq = new Uint8Array(analyser.frequencyBinCount);
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d', {willReadFrequently: true});
        window.tones = new Set();
        setInterval(() => {
            if (!video.currentSrc.startsWith('blob:') || video.srcObject || video.paused ||
                video.readyState < 2 || !video.videoWidth) return;
            ctx.drawImage(video, 0, 0, 1, 1);
            const [r, g] = ctx.getImageData(0, 0, 1, 1).data;
            analyser.getByteFrequencyData(freq);
            const peak = Math.max(...freq);
            const hz = freq.indexOf(peak) * ac.sampleRate / analyser.fftSize;
            if (peak > 100 && r > g + 80 && Math.abs(hz - 440) < 45) tones.add(440);
            if (peak > 100 && g > r + 80 && Math.abs(hz - 880) < 45) tones.add(880);
        }, 60);
    }, {once: true});
}"""


def check_viewer(page, open_room, code, segments, case):
    attempts, _, errors, operations, _ = open_room(page, "https-hot" if case == "playing" else "https-cold", webm=True)
    switches, reads, events = [], [], []
    page.on("request", lambda req: events.append(req.post_data_json) if req.url.endswith("/playback") else None)

    def switch(route):
        switches.append(route.request.headers.get("authorization"))
        route.fulfill(json={"ok": True, "fallbackMime": MIME})

    def segment(route):
        assert route.request.headers.get("authorization") == "Bearer fixture-1"
        after = parse_qs(urlsplit(route.request.url).query).get("after", [None])[0]
        reads.append(after)
        if case == "revoked":
            route.fulfill(status=403)
            return
        if case == "invalid-webm":
            route.fulfill(body=b"invalid local test media", content_type="video/webm",
                          headers={"X-Cast-Cursor": CURSORS[0]})
            return
        if after is None:
            idx = 0
        elif after == CURSORS[0]:
            idx = 1
        else:
            assert after == CURSORS[1]
            route.fulfill(status=204)
            return
        route.fulfill(body=segments[idx], content_type="video/webm", headers={"X-Cast-Cursor": CURSORS[idx]})

    page.route("**/fallback", switch)
    page.route("**/segment*", segment)
    page.evaluate(OBSERVE)
    submitted = "wrong code" if case == "wrong-code" else code
    page.locator("#join-code").fill(submitted)
    page.get_by_role("button", name="全屏观看").tap()
    if case == "wrong-code":
        expect(page.locator("#feedback")).to_have_text("口令不正确。")
    else:
        if case == "playing":
            page.wait_for_function("document.fullscreenElement === document.querySelector('#viewer')")
            page.evaluate("window.originalViewer = document.fullscreenElement")
        else:
            expect(page.locator('#connection-status[data-stage="connecting"]')).to_be_visible()
        if case != "leave":
            page.evaluate("""() => {
                viewerPC.iceConnectionState = 'failed';
                viewerPC.dispatchEvent(new Event('iceconnectionstatechange'));
            }""")
            if case in ("revoked", "invalid-webm"):
                expect(page.locator("#retry-media")).to_be_visible()
                expect(page.locator("#incident-reference")).to_be_visible()
                expect(page.locator("#incident-reference")).to_contain_text(DIAGNOSTIC_ID)
                assert "fixture-1" not in page.locator("html").inner_html()
                reason = "download" if case == "revoked" else "decode"
                assert any(e.get("event") == "failure" and e.get("path") == "https" and
                           e.get("reason") == reason for e in events), events
                assert not any(e.get("event") == "first-frame" and e.get("path") == "https" for e in events)
            else:
                expect(page.locator("#playback-route")).to_contain_text("网页线路", timeout=15000)
                expect(page.locator("#incident-reference")).to_be_hidden()
                heartbeat = page.expect_response("**/heartbeat", timeout=12000) if case == "initial" else nullcontext()
                with heartbeat:
                    try:
                        page.wait_for_function("tones.size === 2", timeout=12000)
                    except PlaywrightTimeoutError:
                        status = page.locator("#viewer video").evaluate("""v => ({
                            tones: [...window.tones], position: v.currentTime, frames: v.webkitDecodedFrameCount,
                            buffered: Array.from({length: v.buffered.length},
                                (_, i) => [v.buffered.start(i), v.buffered.end(i)])
                        })""")
                        raise AssertionError(f"{case}: missing decoded segment, {status}") from None
                if case == "initial":
                    assert ("heartbeat", "fixture-1") in operations
                assert reads[:2] == [None, CURSORS[0]], reads
                assert not any(action == "leave" for action, _ in operations)
                assert any(e.get("event") == "first-frame" and e.get("path") == "https" for e in events), events
            assert switches == ["Bearer fixture-1"], operations
            assert any(e.get("event") == "path-switch" and e.get("path") == "https" for e in events), events
            assert any(e.get("event") == "failure" and e.get("path") == "webrtc" for e in events), events
            if case == "playing":
                assert page.evaluate("""originalViewer === document.fullscreenElement &&
                    !fullscreenTransitions.includes(null) && fullscreenRequests.length === 1""")
            if case in ("initial", "playing"):
                page.locator("#viewer").tap()
        page.locator("#leave").tap()
        expect(page.get_by_role("button", name="旧通道")).to_be_visible()
    fetched = len(reads)
    page.clock.fast_forward(30000)
    assert attempts == [submitted] and len(reads) == fetched and not errors, (operations, errors)
    if case in ("wrong-code", "leave"):
        assert not switches and not reads
    if case in ("initial", "playing"):
        assert not any(e.get("event") == "failure" and e.get("path") == "https" for e in events), events
    if case != "wrong-code":
        assert operations.count(("leave", "fixture-1")) == 1, operations


def check_https_cases(browser, open_room, code):
    segments = record_segments(browser)
    for case in ("initial", "playing", "wrong-code", "leave", "revoked", "invalid-webm"):
        page = browser.new_page(has_touch=True)
        try:
            page.clock.install()
            check_viewer(page, open_room, code, segments, case)
        finally:
            page.close()
