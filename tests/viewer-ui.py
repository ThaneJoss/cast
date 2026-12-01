"""Run the offline receiver regression with Python Playwright and Chromium.

    npm run build
    python tests/viewer-ui.py

Set CHROME_BIN to override the system Chromium executable. The browser loads the
built assets and plays a local canvas track through the receiver's normal UI.
"""
import os
from pathlib import Path
import shutil

from playwright.sync_api import expect, sync_playwright


ASSETS = Path(__file__).resolve().parents[1] / ".cloudflare/output/v1/workers/default/assets"
ORIGIN = "http://127.0.0.1"
ROOM = {"id": "legacy", "name": "旧通道", "viewers": 0, "maxViewers": 5}
LEGACY_CODE = "  映渡-Café-123456789🙂  "

# The mock transport delivers a real video track, so the player still has to
# render a frame before its fullscreen control can be used.
LOCAL_MEDIA = """window.RTCPeerConnection = class extends EventTarget {
    connectionState = 'connected';
    iceGatheringState = 'complete';
    setRemoteDescription() {
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d');
        const stream = canvas.captureStream(10);
        let frame = 0;
        this.timer = setInterval(() => {
            ctx.fillStyle = ++frame % 2 ? 'red' : 'green';
            ctx.fillRect(0, 0, canvas.width, canvas.height);
        }, 100);
        this.dispatchEvent(Object.assign(new Event('track'), { track: stream.getVideoTracks()[0] }));
    }
    createAnswer() { return { type: 'answer', sdp: 'a=candidate:fixture' }; }
    setLocalDescription(answer) { this.localDescription = answer; }
    close() { clearInterval(this.timer); }
};"""


def check_viewer(page):
    attempts = []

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
        elif path in {f"/api/channels/legacy/{action}" for action in ("answer", "playback", "heartbeat", "leave")}:
            route.fulfill(json={"ok": True})
        else:
            route.abort()

    page.add_init_script(LOCAL_MEDIA)
    page.route("**/*", respond)
    page.goto(ORIGIN)
    page.locator('a[href="#send"]').click()
    page.locator("#room-code").fill(LEGACY_CODE)
    page.locator("#start").click()
    expect(page.locator("#room-code")).to_have_attribute("aria-invalid", "true")
    page.locator("#room-code").fill("0007")
    assert page.locator("#room-code").evaluate("field => field.checkValidity()")

    page.locator(".back").click()
    page.locator('a[href="#receive"]').click()
    page.get_by_role("button", name="旧通道").click()
    join = page.get_by_role("button", name="全屏观看")
    field = page.locator("#join-code")
    join.click()
    expect(field).to_have_attribute("aria-invalid", "true")
    assert not attempts
    field.fill("wrong fixture")
    join.click()
    expect(page.locator("#feedback")).to_have_text("口令不正确。")
    field.fill(LEGACY_CODE)
    join.click()
    page.wait_for_function("document.querySelector('#viewer video')?.videoWidth > 0")
    assert attempts == ["wrong fixture", LEGACY_CODE]

    viewer = page.locator("#viewer")
    tools = viewer.locator(".tools")
    full = viewer.locator("#full")
    # A touch-capable viewer starts expanded and enters native fullscreen
    # explicitly. Playwright's mouse still produces genuine pointer events.
    expect(full).to_have_text("进入全屏")
    assert viewer.evaluate("el => !document.fullscreenElement && el.classList.contains('expanded')")
    expect(tools).to_have_css("opacity", "0")
    page.mouse.move(40, 40)
    expect(tools).to_have_css("opacity", "1")
    page.keyboard.press("Tab")
    expect(full).to_be_focused()
    expect(tools).to_have_css("opacity", "1")
    page.keyboard.press("Shift+Tab")
    expect(tools.locator(":focus")).to_have_count(0)
    expect(tools).to_have_css("opacity", "0")
    page.keyboard.press("Tab")
    expect(full).to_be_focused()
    expect(tools).to_have_css("opacity", "1")
    full.click()
    page.wait_for_function("document.fullscreenElement === document.querySelector('#viewer')")
    expect(full).to_be_focused()
    expect(tools).to_have_css("opacity", "0")
    expect(tools).to_have_css("pointer-events", "none")
    page.keyboard.press("Tab")
    expect(tools.locator(":focus")).to_be_visible()
    page.wait_for_timeout(3100)  # Stay idle beyond the player's 2.8 s timeout.
    expect(tools).to_have_css("opacity", "1")
    expect(tools).to_have_css("pointer-events", "auto")


if __name__ == "__main__":
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=os.getenv("CHROME_BIN") or shutil.which("chromium"))
        try:
            assert (ASSETS / "app.js").is_file(), "Run npm run build before the receiver test"
            check_viewer(browser.new_page(has_touch=True))
        finally:
            browser.close()
    print("Local receiver passed legacy authorization, expanded/fullscreen pointer idle and keyboard focus checks.")
