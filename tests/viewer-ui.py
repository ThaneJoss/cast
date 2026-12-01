"""Exercise the built receiver with Python Playwright and a touch-capable Chromium.

    npm run build
    python tests/viewer-ui.py

Set CHROME_BIN to override the system Chromium executable. The browser draws and
plays a local canvas stream and uses its real fullscreen API for successful calls.
"""
import os
from pathlib import Path
import shutil

from playwright.sync_api import expect, sync_playwright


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
const pendingRequests = window.pendingRequests = [];

window.RTCPeerConnection = class extends EventTarget {
    connectionState = 'connected';
    iceGatheringState = 'complete';
    async setRemoteDescription() {
        window.viewerPC = this;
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
        this.dispatchEvent(Object.assign(new Event('track'), { track: stream.getVideoTracks()[0] }));
    }
    createAnswer() { return { type: 'answer', sdp: 'a=candidate:fixture' }; }
    setLocalDescription(answer) { this.localDescription = answer; }
    close() { clearInterval(this.timer); }
};"""


def join_room(page, scenario, check_auth=False):
    attempts = []
    reports = []
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))

    def respond(route):
        path = route.request.url.removeprefix(ORIGIN)
        if path in ("/", "/startup.js", "/styles.css", "/favicon.svg", "/app.js"):
            route.fulfill(path=ASSETS / (path.lstrip("/") or "index.html"))
        elif path == "/api/channels" and route.request.method == "GET":
            route.fulfill(json={"channels": [ROOM]})
        elif path == "/api/channels/legacy/join":
            code = route.request.post_data_json["password"]
            attempts.append(code)
            if code == LEGACY_CODE:
                route.fulfill(json={"sessionDescription": {"type": "offer", "sdp": "fixture"},
                                    "iceServers": [], "token": "fixture"})
            else:
                route.fulfill(status=403, json={"code": "BAD_PASSWORD", "error": "口令不正确。"})
        elif path == "/api/channels/legacy/playback":
            reports.append(route.request.post_data_json["event"])
            route.fulfill(json={"ok": True})
        elif path in {f"/api/channels/legacy/{action}" for action in ("answer", "heartbeat", "leave")}:
            route.fulfill(json={"ok": True})
        else:
            route.abort()

    page.add_init_script(f"const scenario = '{scenario}';\n" + LOCAL_MEDIA)
    page.route("**/*", respond)
    page.goto(ORIGIN)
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
    field.fill(LEGACY_CODE)
    join.tap()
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
        # The host finally approves after a transport failure. A fresh tap
        # lets Chromium enter the original native element for this regression.
        page.evaluate("""() => {
            viewerPC.connectionState = 'failed';
            viewerPC.dispatchEvent(new Event('connectionstatechange'));
        }""")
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


if __name__ == "__main__":
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=os.getenv("CHROME_BIN") or shutil.which("chromium"))
        try:
            assert (ASSETS / "app.js").is_file(), "Run npm run build before the receiver test"
            for scenario in ("native", "expired", "reject", "pending", "unsupported"):
                # Select the embedded Android recovery UI while the local
                # Chromium still provides the gesture, rendering and full screen.
                user_agent = None
                if scenario in ("pending", "unsupported"):
                    user_agent = "Mozilla/5.0 (Linux; Android 8.0; fixture; wv) Chrome/75.0 Mobile"
                page = browser.new_page(has_touch=True, user_agent=user_agent)
                try:
                    if scenario == "native":
                        check_touch_fullscreen(page)
                    elif scenario == "expired":
                        check_expired_activation(page)
                    else:
                        check_failed_request(page, scenario)
                finally:
                    page.close()
        finally:
            browser.close()
    print("Touch fullscreen, expired activation, request recovery and receiver authorization passed.")
