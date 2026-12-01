"""Run against a deployed Cast site with installed Chromium and Python Playwright.

    python -m pip install playwright
    python tests/browser-smoke.py https://cast.example

CHROME_BIN can point to an installed Chrome or Chromium executable. Each run
creates one temporary channel and uses a generated tab as its only capture source.
Windows exercises a custom channel name and numeric access code; other platforms exercise
automatic generation. Use --mode custom or --mode generated to select either flow.
Pass --verify-relay to restrict the second receiver to TURN over TLS on port 443.
"""
import argparse
import asyncio
import json
import os
from pathlib import Path
import re
import secrets
import shutil
from urllib.parse import urlparse

from playwright.async_api import async_playwright

SOURCE_TITLE = "Cast smoke test animation"
SOURCE_HTML = """<!doctype html><title>Cast smoke test animation</title>
<style>body{animation:color .8s steps(1,end) infinite}
@keyframes color{0%{background:#ed3822}50%{background:#269c43}}</style>
<h1>Cast media test</h1>"""
OBSERVE_CONNECTIONS = """window.castTestPeers = [];
window.castTestFullscreenFrames = [];
const nativeFullscreen = Element.prototype.requestFullscreen;
Element.prototype.requestFullscreen = function (...args) {
  const video = this.querySelector("video");
  window.castTestFullscreenFrames.push({ width: video?.videoWidth, ready: video?.readyState });
  return nativeFullscreen.apply(this, args);
};
window.RTCPeerConnection = class extends RTCPeerConnection {
  constructor(...args) { super(...args); window.castTestPeers.push(this); }
};"""
MEDIA_STATS = """async () => {
  const v = document.querySelector('video');
  const reports = [];
  for (const peer of window.castTestPeers) {
    const stats = await peer.getStats();
    const track = [...stats.values()].find(s => s.type === 'inbound-rtp' && s.kind === 'video');
    reports.push({state: peer.connectionState, ice: peer.iceConnectionState,
      framesDecoded: track?.framesDecoded, bytesReceived: track?.bytesReceived});
  }
  return { reports, width: v?.videoWidth, height: v?.videoHeight,
    fullscreen: document.fullscreenElement?.id === 'viewer' };
}"""
CHECK_COLORS = """async () => {
  const video = document.querySelector('video');
  const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1;
  const ctx = canvas.getContext('2d', {willReadFrequently: true});
  const colors = new Set();
  for(let i=0; i < 40 && colors.size < 2; i++) {
    ctx.drawImage(video, video.videoWidth/2, video.videoHeight/2, 1, 1, 0, 0, 1, 1);
    const [r,g] = ctx.getImageData(0,0,1,1).data;
    if(r>g+50) colors.add('red'); if(g>r+50) colors.add('green');
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  return [...colors].sort();
}"""


async def fill_access_code(field, code):
    # Playwright includes fill() arguments in timeout diagnostics. Keep the
    # short-lived access code out of the job log, including on failed runs.
    try:
        await field.fill(code)
    except Exception:
        raise RuntimeError("Could not fill the viewing code field") from None


async def check_code_input(field, *, joining):
    assert await field.is_visible()
    assert await field.evaluate("""el => el.type === 'text' && el.autocomplete === 'off' &&
        getComputedStyle(el).webkitTextSecurity === 'none'""")
    assert await field.evaluate("el => el.inputMode") == ("" if joining else "numeric")
    assert await field.evaluate("el => el.required") == joining
    for sample in ("0", "0012345678901234", "12A4", "１２３", "1" * 17, ""):
        await fill_access_code(field, sample)
        assert await field.input_value() == sample
        valid = bool(sample) if joining else (not sample or bool(re.fullmatch(r"[0-9]{1,16}", sample)))
        assert await field.evaluate("el => el.checkValidity()") == valid


async def check_fullscreen_code_retry(viewer, access_code):
    # An empty native fullscreen layer can strand an Android WebView. Hold the
    # real authorization request so the in-page progress can be inspected.
    release_join = asyncio.Event()

    async def hold_join(route):
        await release_join.wait()
        await route.continue_()

    await viewer.route("**/api/channels/*/join", hold_join, times=1)
    try:
        wrong_code = ("1" if access_code.startswith("0") else "0") + access_code[1:]
        await fill_access_code(viewer.locator("#join-code"), wrong_code)
        async with viewer.expect_response(lambda r: urlparse(r.url).path.endswith("/join")) as denied:
            await viewer.get_by_role("button", name="全屏观看").click()
            await viewer.locator('#connection-status[data-stage="authorizing"]').wait_for(timeout=5000)
            assert await viewer.locator("#leave").is_visible()
            assert await viewer.evaluate("""() => {
                const rect = document.querySelector('#viewer').getBoundingClientRect();
                return rect.top === 0 && rect.left === 0 && rect.width >= innerWidth &&
                    rect.height >= innerHeight && !document.fullscreenElement;
            }""")
            release_join.set()
        assert (await denied.value).status == 403, "Expected the server to reject the incorrect numeric code"
        feedback = viewer.locator("#feedback.error")
        await feedback.wait_for(timeout=5000)
        assert await feedback.evaluate("el => el.getBoundingClientRect().top >= 0 && el.getBoundingClientRect().bottom <= innerHeight")
        assert await viewer.locator("#join-code").is_editable()
        assert await viewer.evaluate("!document.querySelector('video').srcObject && !window.castTestFullscreenFrames.length")
    finally:
        release_join.set()


async def check_startup(browser, url):
    # The landing page and recovery link must remain usable when the interactive
    # bundle cannot start. Exercise retry against a new document and a real API.
    context = await browser.new_context()
    try:
        page = await context.new_page()
        await page.goto(url)
        await page.locator('html[data-app-ready="true"] #home-view').wait_for()
        for role in ("send", "receive"):
            assert await page.locator(f'#home-view a[href="#{role}"]').is_visible()
        await page.goto(url.rstrip("/") + "/#send")
        await page.reload()
        await page.locator("#room-name").fill("启动验收")
        assert await page.locator("#preview-name").inner_text() == "启动验收"

        await page.route("**/app.js*", lambda route: route.abort("failed"))
        await page.goto(url.rstrip("/") + "/#receive")
        await page.reload()
        await page.locator("#startup-feedback.failed").wait_for()
        assert await page.locator('#home-view a[href="#receive"]').is_visible()
        await page.get_by_role("button", name="使用指南").click()
        await page.get_by_role("button", name="关闭指南").click()
        await page.unroute("**/app.js*")
        await page.locator("#startup-retry").click()
        await page.locator('html[data-app-ready="true"] #active-view #refresh').wait_for()
        async with page.expect_response(lambda r: urlparse(r.url).path == "/api/channels") as refresh:
            await page.locator("#refresh").click()
        assert (await refresh.value).status == 200

        # If the recovery script itself was lost, the HTML retry form still
        # opens a new document after network access is restored.
        await context.route("**/startup.js*", lambda route: route.abort("failed"))
        await page.goto(url.rstrip("/") + "/#send")
        await page.reload()
        await page.locator("#startup-retry").wait_for()
        assert await page.locator('#home-view a[href="#receive"]').is_visible()
        await context.unroute("**/startup.js*")
        async with context.expect_page() as reopened:
            await page.locator("#startup-retry").click()
        recovered = await reopened.value
        await recovered.locator("#room-name").fill("恢复验收")
        assert await recovered.locator("#preview-name").inner_text() == "恢复验收"
    finally:
        await context.close()

    context = await browser.new_context(java_script_enabled=False)
    try:
        page = await context.new_page()
        await page.goto(url)
        await page.locator("#home-view noscript p").wait_for()
        await page.locator('#home-view a[href="#send"]').click()
        await page.locator("#startup-retry").wait_for()
        assert await page.locator('#home-view a[href="#receive"]').is_visible()
    finally:
        await context.close()


async def run(url, mode, startup_only=False, verify_relay=False):
    executable = os.getenv("CHROME_BIN") or shutil.which("chromium") or shutil.which("google-chrome")
    if not executable and os.name == "nt":
        for directory in ("PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA"):
            candidate = Path(os.getenv(directory, "")) / "Google/Chrome/Application/chrome.exe"
            if candidate.is_file():
                executable = str(candidate)
                break
    if not executable:
        raise RuntimeError("Install Chromium or set CHROME_BIN")
    async with async_playwright() as pw:
        browser = await pw.chromium.launch(executable_path=Path(executable), args=[
            "--enable-usermedia-screen-capturing",
            "--auto-select-tab-capture-source-by-title=" + SOURCE_TITLE,
            "--disable-background-timer-throttling", "--disable-renderer-backgrounding",
        ])
        await check_startup(browser, url)
        if startup_only:
            await browser.close()
            print("Startup, direct links, retry and JavaScript-disabled landing passed.")
            return
        sender_context = await browser.new_context(viewport={"width": 1024, "height": 640})
        await sender_context.add_init_script(OBSERVE_CONNECTIONS)
        source = await sender_context.new_page()
        await source.set_content(SOURCE_HTML)
        sender = await sender_context.new_page()
        events = []
        viewers = []
        try:
            await sender.goto(url)
            sender.on("response", lambda r: events.append((r.request.method, urlparse(r.url).path.rsplit("/", 1)[-1], r.status))
                      if "/api/" in r.url else None)
            await sender.locator('a[href="#send"]').click()
            name_field = sender.locator("#room-name")
            code_field = sender.locator("#room-code")
            assert await name_field.input_value() == "" and await code_field.input_value() == ""
            await check_code_input(code_field, joining=False)
            if mode == "custom":
                custom_name = "浏览器验收 · " + secrets.token_hex(5)
                custom_code = f"0{secrets.randbelow(10**15):015d}"
                await name_field.fill(custom_name)
                await fill_access_code(code_field, custom_code)
            await sender.get_by_role("button", name="开始投屏").click()
            await sender.locator("#reveal, #feedback.error").wait_for(timeout=65000)
            if not await sender.locator("#reveal").count():
                raise AssertionError({"message": await sender.locator("#feedback").inner_text(),
                                      "signaling": events, "media": await sender.evaluate(MEDIA_STATS)})
            await sender.locator("#reveal").click()
            access_code = await sender.locator("#code").inner_text()
            room = await sender.locator("#channel-name").inner_text()
            if mode == "custom":
                assert room == custom_name, "Sender changed the chosen channel name"
                assert access_code == custom_code, "Sender changed the chosen numeric code"
            else:
                assert room.strip(), "Expected an automatically generated channel name"
                assert re.fullmatch(r"[0-9]{8}", access_code), "Expected an eight-digit generated code"
            for index in range(2):
                context = await browser.new_context()
                restrict_relay = verify_relay and index == 1
                receiver_script = OBSERVE_CONNECTIONS
                if restrict_relay:
                    receiver_script += "\n" + Path(__file__).with_name("relay-check.js").read_text(encoding="utf-8")
                await context.add_init_script(receiver_script)
                viewer = await context.new_page()
                viewers.append(viewer)
                await viewer.goto(url)
                await viewer.locator('a[href="#receive"]').click()
                await viewer.get_by_role("button", name=room, exact=False).click()
                if index == 0:
                    await check_code_input(viewer.locator("#join-code"), joining=True)
                    await check_fullscreen_code_retry(viewer, access_code)
                if index == 1:
                    # Force a valid connection to outlive Chrome's transient
                    # activation, then use the same fullscreen control as a user.
                    async def slow_join(route):
                        await asyncio.sleep(6)
                        await route.continue_()
                    await viewer.route("**/api/channels/*/join", slow_join, times=1)
                await fill_access_code(viewer.locator("#join-code"), access_code)
                await viewer.get_by_role("button", name="全屏观看").click()
                await viewer.wait_for_function("""() => {
                  const video = document.querySelector('video');
                  return video?.videoWidth > 0 && video.readyState >= 2 &&
                    !document.querySelector('#viewer').classList.contains('waiting');
                }""", timeout=55000)
                assert await viewer.evaluate(CHECK_COLORS) == ["green", "red"], "Expected both source colors in decoded video"
                if index == 1:
                    assert not await viewer.evaluate("Boolean(document.fullscreenElement)"), "Expired activation should leave the page filled"
                if not await viewer.evaluate("Boolean(document.fullscreenElement)"):
                    await viewer.locator(".viewer-screen").hover()
                    await viewer.get_by_role("button", name="进入全屏").click()
                await viewer.wait_for_function("document.fullscreenElement?.id === 'viewer'", timeout=5000)
                fullscreen_frames = await viewer.evaluate("window.castTestFullscreenFrames")
                assert fullscreen_frames and all(frame["width"] > 0 and frame["ready"] >= 2 for frame in fullscreen_frames)
                media = await viewer.evaluate(MEDIA_STATS)
                assert media["fullscreen"] and any((p.get("framesDecoded") or 0) > 1 for p in media["reports"])
                if restrict_relay:
                    relay = await viewer.evaluate("window.castTestSelectedRelay()")
                    assert relay.get("onlyTls443") and relay.get("candidateType") == "relay" and relay.get("relayProtocol") == "tls", relay
                    assert relay["bytesReceived"] > 0 and relay["framesDecoded"] > 1, relay
                    media["selectedRelay"] = relay
                print(json.dumps({"mode": mode, "viewer": index + 1, "media": media}, ensure_ascii=False), flush=True)
                if index == 0:
                    # Losing a viewer's track does not imply the sender stopped.
                    # The channel remains live throughout the viewer's retry.
                    await viewer.evaluate("document.querySelector('video').srcObject.getVideoTracks()[0].dispatchEvent(new Event('ended'))")
                    await viewer.locator("#retry-media").wait_for(timeout=5000)
                    assert not await viewer.locator("#join-code").is_visible()
                    await viewer.locator("#retry-media").click()
                    await viewer.wait_for_function("""() => document.querySelector('video')?.videoWidth > 0 &&
                        !document.querySelector('#viewer').classList.contains('waiting')""", timeout=55000)
                    assert await viewer.evaluate(CHECK_COLORS) == ["green", "red"], "Reconnected viewer must decode new frames"

            await sender.get_by_role("button", name="结束投屏").click()
            await sender.get_by_text("投屏已结束。", exact=True).wait_for(timeout=20000)
            for page in viewers:
                await page.get_by_role("heading", name="在线通道", exact=True).wait_for(timeout=45000)
                await page.get_by_role("button", name=room, exact=False).wait_for(state="detached")
            print("Two independent receivers decoded the generated animation in fullscreen and observed the channel close.")
        finally:
            if await sender.locator("#end").is_visible():
                await sender.locator("#end").click()
            await browser.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("url", help="Cast site to test")
    parser.add_argument("--mode", choices=["generated", "custom"],
                        default="custom" if os.name == "nt" else "generated")
    parser.add_argument("--startup-only", action="store_true", help="Check landing, role links and recovery without starting a cast")
    parser.add_argument("--verify-relay", action="store_true", help="Require the second receiver to decode video via TURN/TLS on port 443")
    args = parser.parse_args()
    asyncio.run(run(args.url, args.mode, args.startup_only, args.verify_relay))
