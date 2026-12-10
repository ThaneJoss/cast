"""Exercise the built receiver with Python Playwright and a touch-capable Chromium.

    npm run build
    python -B tests/viewer-ui.py

Set CHROME_BIN to override the system Chromium executable. The browser draws a
local canvas stream, records synthetic VP8/Opus segments and exercises its real
media decoder and fullscreen API. All endpoints are served by local fixtures.
"""
import os
from pathlib import Path
import shutil
from time import monotonic

from playwright.sync_api import expect, sync_playwright
from https_viewer import DIAGNOSTIC_ID, check_https_cases


ASSETS = Path(__file__).resolve().parents[1] / "dist/client"
ORIGIN = "http://127.0.0.1"
ROOM = {"id": "legacy", "name": "旧通道", "viewers": 0, "maxViewers": 5}
LEGACY_CODE = "  映渡-Café-123456789🙂  "

LOCAL_MEDIA = """const fullscreenRequests = window.fullscreenRequests = [];
window.fullscreenTransitions = [];
document.addEventListener('fullscreenchange', () => {
    fullscreenTransitions.push(document.fullscreenElement?.id || null);
});
const nativeFullscreen = Element.prototype.requestFullscreen;
Element.prototype.requestFullscreen = function(options) {
    const video = this.querySelector('video');
    fullscreenRequests.push({
        target: this.id, navigationUI: options?.navigationUI, active: navigator.userActivation.isActive,
        playing: Boolean(video && !video.paused && video.readyState >= 2 && video.videoWidth > 0),
    });
    if (scenario === 'reject' && fullscreenRequests.length === 1)
        return Promise.reject(new DOMException('Fixture denied fullscreen', 'NotAllowedError'));
    if (scenario === 'pending')
        return new Promise((resolve, reject) => pendingRequests.push({
            allow: () => resolve(nativeFullscreen.call(this, options)), reject,
        }));
    return nativeFullscreen.call(this, options);
};
if (scenario === 'unsupported') Element.prototype.requestFullscreen = undefined;
if (scenario === 'ice-manual') {
    HTMLMediaElement.prototype.play = () =>
        Promise.reject(new DOMException('Fixture cannot play media', 'NotSupportedError'));
}
const pendingRequests = window.pendingRequests = [];
window.connectionCount = 0;

window.RTCPeerConnection = class extends EventTarget {
    connectionState = 'connected';
    iceGatheringState = 'complete';
    async setRemoteDescription() {
        window.viewerPC = this;
        connectionCount++;
        if (scenario === 'https-cold' ||
            (scenario.startsWith('ice-') && !scenario.endsWith('-playing') &&
             (scenario !== 'ice-recovers' || connectionCount === 1))) {
            this.connectionState = 'connecting';
            this.iceConnectionState = 'checking';
            if (scenario !== 'ice-manual') return;
        }
        // Let the joining tap's real activation expire before delivering media.
        if (scenario === 'expired') await new Promise(resolve => setTimeout(resolve, 6100));
        window.activationAtTrack = navigator.userActivation.isActive;
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d');
        const stream = canvas.captureStream(10);
        let frame = 0;
        this.timer = setInterval(() => {
            ctx.fillStyle = ++frame % 2 ? 'red' : 'lime';
            ctx.fillRect(0, 0, canvas.width, canvas.height);
        }, 100);
        this.track = stream.getVideoTracks()[0];
        this.dispatchEvent(Object.assign(new Event('track'), { track: this.track }));
    }
    createAnswer() { return { type: 'answer', sdp: 'a=candidate:fixture' }; }
    setLocalDescription(answer) { this.localDescription = answer; }
    close() { clearInterval(this.timer); }
};"""


def open_room(page, scenario, check_auth=False, webm=False):
    origin = "https://cast.test" if webm else ORIGIN
    attempts = []
    reports = []
    errors = []
    operations = []
    held_leaves = []
    page.on("pageerror", lambda error: errors.append(str(error)))

    def respond(route):
        path = route.request.url.removeprefix(origin)
        if path in ("/", "/startup.js", "/styles.css", "/favicon.svg", "/app.js"):
            route.fulfill(path=ASSETS / (path.lstrip("/") or "index.html"))
        elif path == "/api/channels" and route.request.method == "GET":
            route.fulfill(json={"channels": [ROOM]})
        elif path == "/api/channels/legacy/join":
            code = route.request.post_data_json["password"]
            attempts.append(code)
            seat = f"fixture-{len(attempts)}"
            operations.append(("join", seat))
            if code == LEGACY_CODE:
                subscription = {"sessionDescription": {"type": "offer", "sdp": "fixture"},
                                "iceServers": [], "token": seat}
                if webm:
                    assert route.request.post_data_json.get("supportsFallback") is True
                    subscription["fallbackMime"] = "video/webm;codecs=vp8,opus"
                    subscription["diagnosticId"] = DIAGNOSTIC_ID
                route.fulfill(json=subscription)
            else:
                route.fulfill(status=403, json={"code": "BAD_PASSWORD", "error": "口令不正确。"})
        elif path in {f"/api/channels/legacy/{action}" for action in ("answer", "heartbeat", "leave", "playback")}:
            action = path.rsplit("/", 1)[-1]
            seat = route.request.headers["authorization"].removeprefix("Bearer ")
            if action == "playback":
                action = route.request.post_data_json["event"]
                reports.append(action)
            operations.append((action, seat))
            if scenario.startswith("ice-") and action == "leave" and seat == "fixture-1":
                held_leaves.append(route)
            elif action == "leave":
                route.fulfill(json={"ok": True, "mediaSeatReleased": True})
            else:
                route.fulfill(json={"ok": True})
        else:
            route.abort()

    page.add_init_script(f"const scenario = '{scenario}';\n" + LOCAL_MEDIA)
    page.route("**/*", respond)
    page.goto(origin)
    assert page.evaluate("matchMedia('(pointer: coarse)').matches && navigator.maxTouchPoints > 0")
    if check_auth:
        page.locator('a[href="#send"]').click()
        page.locator("#room-code").fill(LEGACY_CODE)
        page.locator("#start").click()
        expect(page.locator("#room-code")).to_have_attribute("aria-invalid", "true")
        page.locator("#room-code").fill("0007")
        assert page.locator("#room-code").evaluate("field => field.checkValidity()")
        page.locator(".back").click()

    page.locator('a[href="#receive"]').tap()
    page.get_by_role("button", name="旧通道").tap()
    join = page.get_by_role("button", name="全屏观看")
    field = page.locator("#join-code")
    if check_auth:
        join.tap()
        expect(field).to_have_attribute("aria-invalid", "true")
        assert not attempts
        field.fill("wrong fixture")
        join.tap()
        expect(page.locator("#feedback")).to_have_text("口令不正确。")
        assert attempts == ["wrong fixture"] and not reports
        assert page.evaluate("!document.fullscreenElement && fullscreenRequests.length === 0")
    return attempts, reports, errors, operations, held_leaves


def join_room(page, scenario, check_auth=False):
    attempts, reports, errors, _, _ = open_room(page, scenario, check_auth)
    field = page.locator("#join-code")
    field.fill(LEGACY_CODE)
    page.get_by_role("button", name="全屏观看").tap()
    wait_for_video(page)
    assert attempts[-1] == LEGACY_CODE
    return reports, errors


def wait_for_video(page):
    # Sample actual decoded pixels. Native request instrumentation separately
    # records video readiness at call time, including any premature attempt.
    page.wait_for_function("""() => {
        const video = document.querySelector('#viewer video');
        if (!video || !video.videoWidth || video.paused || video.readyState < 2) return false;
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d');
        ctx.drawImage(video, 0, 0, 1, 1);
        const [r, g] = ctx.getImageData(0, 0, 1, 1).data;
        return (r > 180 || g > 180) && !document.querySelector('#full').hidden;
    }""")


def check_native(page, reports):
    page.wait_for_function("document.fullscreenElement === document.querySelector('#viewer')")
    expect(page.locator("#full")).to_have_text("退出全屏")
    calls = page.evaluate("fullscreenRequests")
    assert calls and all(call == {"target": "viewer", "navigationUI": "hide", "active": True, "playing": True}
                         for call in calls), calls
    assert reports.count("fullscreen") == 1 and "first-frame" in reports, reports


def check_touch_fullscreen(page):
    reports, errors = join_room(page, "native", check_auth=True)
    assert page.evaluate("window.activationAtTrack")
    check_native(page, reports)
    assert page.evaluate("fullscreenRequests.length === 1")

    tools = page.locator("#viewer .tools")
    full = page.locator("#full")
    expect(tools).to_have_css("opacity", "0")
    expect(tools).to_have_css("pointer-events", "none")
    page.mouse.move(40, 40)
    expect(tools).to_have_css("opacity", "1")
    page.keyboard.press("Tab")
    expect(full).to_be_focused()
    page.wait_for_timeout(3100)  # The toolbar stays visible for a keyboard user.
    expect(tools).to_have_css("opacity", "1")
    expect(tools).to_have_css("pointer-events", "auto")

    full.tap()
    page.wait_for_function("!document.fullscreenElement")
    expect(full).to_have_text("进入全屏")
    page.wait_for_timeout(3100)
    expect(tools).to_have_css("opacity", "1")
    full.tap()
    check_native(page, reports)
    assert page.evaluate("fullscreenRequests.length === 2") and not errors


def check_expired_activation(page):
    reports, errors = join_room(page, "expired")
    assert page.evaluate("window.activationAtTrack === false && !document.fullscreenElement && !fullscreenRequests.length")
    full = page.locator("#full")
    expect(full).to_have_text("进入全屏")
    tools = page.locator("#viewer .tools")
    page.wait_for_timeout(3100)  # Idle in the page must leave the recovery button usable.
    expect(tools).to_have_css("opacity", "1")
    expect(tools).to_have_css("pointer-events", "auto")
    assert "fullscreen" not in reports
    full.tap()
    check_native(page, reports)
    assert page.evaluate("fullscreenRequests.length === 1") and not errors


def check_failed_request(page, scenario):
    reports, errors = join_room(page, scenario)
    hint = page.locator("#fullscreen-help")
    expect(hint).to_be_visible()
    expect(hint).to_contain_text("全屏")
    expect(hint).to_contain_text("打开")
    assert page.evaluate("!document.fullscreenElement")
    assert "fullscreen" not in reports
    wait_for_video(page)
    if scenario in ("pending", "unsupported"):
        recovery = page.locator("#chrome-receiver")
        expect(recovery).to_be_visible()
        expect(recovery).to_have_attribute("href", "intent://127.0.0.1/#receive#Intent;scheme=http;package=com.android.chrome;end")
    full = page.locator("#full")
    if scenario == "unsupported":
        expect(full).to_have_text("退出铺满")
        full.tap()
        expect(full).to_have_text("铺满页面")
        wait_for_video(page)
        assert not page.evaluate("fullscreenRequests.length") and not errors
        return
    expect(full).to_have_text("进入全屏")
    assert page.evaluate("fullscreenRequests.length === 1")
    if scenario == "reject":
        full.tap()
        check_native(page, reports)
        expect(hint).to_be_hidden()
    else:
        # The host finally approves after the video track ends. A fresh tap
        # lets Chromium enter the original native element for this regression.
        page.evaluate("viewerPC.track.dispatchEvent(new Event('ended'))")
        expect(page.locator("#retry-media")).to_be_visible()
        expect(hint).to_be_hidden()
        page.locator("#connection-status").evaluate("""el =>
            el.addEventListener('click', () => pendingRequests.shift().allow(), { once: true })""")
        page.locator("#connection-status").tap()
        page.wait_for_function("""fullscreenTransitions.includes('viewer') &&
            fullscreenTransitions.at(-1) === null && !document.fullscreenElement""")
        assert "fullscreen" not in reports
        page.locator("#retry-media").tap()
        wait_for_video(page)
        page.locator("#leave").tap()
        expect(page.get_by_role("button", name="旧通道")).to_be_visible()
        page.evaluate("pendingRequests.splice(0).forEach(req => req.reject(new Error('late rejection')))")
        assert page.evaluate("!document.fullscreenElement && !document.querySelector('#viewer')")
        assert reports.count("first-frame") == 2 and "fullscreen" not in reports, reports
    assert not errors, errors


def wait_for_held_leave(page, held_leaves):
    deadline = monotonic() + 5
    while not held_leaves and monotonic() < deadline:
        page.wait_for_timeout(25)
    assert len(held_leaves) == 1, held_leaves
    return held_leaves[0]


def check_manual_retry(page):
    attempts, _, errors, operations, held_leaves = open_room(page, "ice-manual")
    page.locator("#join-code").fill(LEGACY_CODE)
    page.get_by_role("button", name="全屏观看").tap()
    retry = page.locator("#retry-media")
    expect(retry).to_be_visible()
    assert not held_leaves and attempts == [LEGACY_CODE], operations

    retry.tap()
    leave = wait_for_held_leave(page, held_leaves)
    expect(retry).to_be_disabled()
    assert attempts == [LEGACY_CODE], operations
    leave.fulfill(json={"ok": True, "mediaSeatReleased": False})
    expect(page.locator("#connection-status")).to_have_text(
        "上一次媒体席位尚未确认释放。请先离开通道，稍后再加入。")
    expect(retry).to_be_hidden()
    expect(page.locator("#leave")).to_be_visible()
    page.clock.fast_forward(60000)
    assert attempts == [LEGACY_CODE] and operations.count(("leave", "fixture-1")) == 1, operations
    assert not errors, errors


def check_ice_recovery(page, scenario):
    attempts, _, errors, operations, held_leaves = open_room(page, scenario)
    code = "incorrect" if scenario == "ice-wrong-code" else LEGACY_CODE
    page.locator("#join-code").fill(code)
    page.get_by_role("button", name="全屏观看").tap()
    if scenario == "ice-wrong-code":
        expect(page.locator("#feedback")).to_have_text("口令不正确。")
        page.clock.fast_forward(60000)
        assert attempts == [code] and operations == [("join", "fixture-1")] and not errors
        return
    connecting = page.locator('#connection-status[data-stage="connecting"]')
    playing = scenario.endswith("-playing")
    if playing:
        with page.expect_response("**/heartbeat", timeout=12000):
            wait_for_video(page)
        page.evaluate("window.originalViewer = document.getElementById('viewer')")
        assert page.evaluate("originalViewer === document.fullscreenElement && fullscreenRequests.length === 1")
    else:
        expect(connecting).to_be_visible()
    fail_ice = """() => {
        viewerPC.iceConnectionState = 'failed';
        viewerPC.dispatchEvent(new Event('iceconnectionstatechange'));
    }"""
    page.evaluate(fail_ice)
    # Keep the first leave unanswered so merely sending it cannot unlock a seat.
    leave = wait_for_held_leave(page, held_leaves)
    assert attempts == [LEGACY_CODE], operations
    if playing:
        expect(page.locator('#viewer.waiting #connection-status[data-stage="releasing"]')).to_be_visible()
        assert page.evaluate("originalViewer === document.fullscreenElement && !originalViewer.querySelector('video').srcObject")
    if scenario == "ice-exit":
        page.locator("#leave").tap()
        expect(page.get_by_role("button", name="旧通道")).to_be_visible()
    unavailable = scenario == "ice-no-release"
    pending = scenario.startswith("ice-pending")
    legacy = scenario.startswith("ice-legacy")
    confirmed = not (unavailable or pending or legacy)
    reply = {"ok": not unavailable}
    if not (legacy or unavailable):
        reply["mediaSeatReleased"] = confirmed
    leave.fulfill(status=503 if unavailable else 200, json=reply)
    if scenario in ("ice-recovers", "ice-drops-playing"):
        with page.expect_response("**/heartbeat", timeout=12000):
            wait_for_video(page)
        assert ("first-frame", "fixture-2") in operations, operations
        if scenario == "ice-drops-playing":
            assert page.evaluate("""originalViewer === document.getElementById('viewer') &&
                originalViewer === document.fullscreenElement && fullscreenRequests.length === 1 &&
                !fullscreenTransitions.includes(null)""")
        page.locator("#viewer").tap()
        page.locator("#leave").tap()
        expect(page.get_by_role("button", name="旧通道")).to_be_visible()
        assert ("heartbeat", "fixture-2") in operations and ("leave", "fixture-2") in operations, operations
    elif not confirmed:
        expect(page.locator("#connection-status")).to_have_text(
            "上一次媒体席位尚未确认释放。请先离开通道，稍后再加入。")
        expect(page.locator("#retry-media")).to_be_hidden()
        expect(page.locator("#leave")).to_be_visible()
    elif scenario == "ice-fails":
        with page.expect_request("**/leave"):
            page.wait_for_function("connectionCount === 2 && viewerPC.iceConnectionState === 'checking'")
            expect(connecting).to_be_visible()
            page.evaluate(fail_ice)
        expect(page.locator("#retry-media")).to_be_visible()
    # Age past the connection and heartbeat deadlines to catch delayed retries.
    page.clock.fast_forward(60000)
    if scenario == "ice-exit" or not confirmed:
        assert attempts == [LEGACY_CODE], operations
        assert operations.count(("leave", "fixture-1")) == 1, operations
        if not playing:
            assert ("heartbeat", "fixture-1") not in operations, operations
        if not confirmed:
            page.locator("#leave").tap()
            expect(page.get_by_role("button", name="旧通道")).to_be_visible()
    else:
        assert attempts == [LEGACY_CODE, LEGACY_CODE], operations
        assert operations.index(("leave", "fixture-1")) < operations.index(("join", "fixture-2")), operations
        assert ("answer", "fixture-2") in operations, operations
    assert not errors, errors


if __name__ == "__main__":
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=os.getenv("CHROME_BIN") or shutil.which("chromium"))
        try:
            assert (ASSETS / "app.js").is_file(), "Run npm run build before the receiver test"
            for scenario in ("native", "expired", "reject", "pending", "unsupported",
                             "ice-recovers", "ice-drops-playing", "ice-fails", "ice-exit",
                             "ice-no-release", "ice-wrong-code", "ice-pending-initial",
                             "ice-pending-playing", "ice-legacy-initial", "ice-legacy-playing",
                             "ice-manual"):
                # Select the embedded Android recovery UI while the local
                # Chromium still provides the gesture, rendering and full screen.
                user_agent = None
                if scenario in ("pending", "unsupported") or scenario.startswith("ice-"):
                    user_agent = "Mozilla/5.0 (Linux; Android 8.0; fixture; wv) Chrome/75.0 Mobile"
                page = browser.new_page(has_touch=True, user_agent=user_agent)
                try:
                    if scenario == "native":
                        check_touch_fullscreen(page)
                    elif scenario == "expired":
                        check_expired_activation(page)
                    elif scenario.startswith("ice-"):
                        page.clock.install()
                        if scenario == "ice-manual":
                            check_manual_retry(page)
                        else:
                            check_ice_recovery(page, scenario)
                    else:
                        check_failed_request(page, scenario)
                finally:
                    page.close()
            check_https_cases(browser, open_room, LEGACY_CODE)
        finally:
            browser.close()
    print("Touch fullscreen, receiver authorization, ICE reconnection and HTTPS media recovery passed.")
