import { ACCESS_CODE_PATTERN, isAccessCode } from "./src/access-code.js";
import { captureScreen, listRooms, publishScreen, watchRoom } from "./src/client/media.js";
import { playSegments } from "./src/client/http-media.js";
import { prepareReceiverRoute } from "./src/client/receiver-route.js";

const app = document.getElementById("active-view");
const landing = document.getElementById("home-view");
let currentView;
let routeProbe;

function warmReceiverRoute() {
  if (!routeProbe || routeProbe.expired) {
    routeProbe?.stop();
    routeProbe = prepareReceiverRoute();
  }
  return routeProbe;
}

function icon(name) {
  return `<svg class="icon" aria-hidden="true"><use href="#i-${name}"></use></svg>`;
}

function startView() {
  currentView?.abort();
  currentView = new AbortController();
  return currentView.signal;
}

function home() {
  startView();
  document.title = "同屏 · 网页投屏";
  app.hidden = true;
  app.textContent = "";
  landing.hidden = false;
}

function workspace(title, subtitle, panel, layout = "") {
  document.title = `${title} · 同屏`;
  app.innerHTML = `<div class="workspace ${layout}"><a class="back" href="#home">${icon("back")}返回首页</a>
    <h1 tabindex="-1">${title}</h1><p class="intro">${subtitle}</p>${panel}</div>`;
  landing.hidden = true;
  app.hidden = false;
}

function notice(container, message = "", error = false) {
  container.textContent = message;
  container.classList.toggle("error", error);
  container.hidden = !message;
}

function messageFor(error, fallback) {
  return error instanceof Error && /[\u3400-\u9fff]/u.test(error.message) ? error.message : fallback;
}

const controlCharacter = /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Bidi_Control}]/u;

function nameError(value) {
  if (controlCharacter.test(value) || /\p{Cf}/u.test(value.replace(/[\u200C\u200D]/g, ""))) {
    return "通道名称含有换行或不可用的控制字符，请修改。";
  }
  const name = value.trim();
  if (!name) return "";
  if ([...name].length > 32) return "通道名称最多可输入 32 个字符。";
  if (/^[\s\p{Default_Ignorable_Code_Point}]+$/u.test(name)) return "通道名称需要包含可见字符。";
  return "";
}

const accessCodeHint = "请输入 1 至 16 位数字（0–9）。";

function sender(message = "") {
  const signal = startView();
  workspace("发送屏幕", "设置通道后，在 Chrome 中选择要共享的屏幕、窗口或标签页。", `
    <form class="setup-panel" method="post" novalidate>
      <aside class="channel-preview" aria-label="通道预览">
        <h2>${icon("eye")}接收端预览</h2>
        <div class="preview-art" aria-hidden="true">
          <div class="preview-window"><span></span><div class="preview-wallpaper"><i></i></div></div>
          <div class="preview-signal">${icon("up")}</div>
        </div>
        <div class="preview-caption"><strong id="preview-name" dir="auto">自动命名的通道</strong>
          <span>${icon("lock")}凭口令加入</span></div>
      </aside>
      <div class="setup-controls">
        <h2>准备投屏</h2>
        <div class="setup-field"><label for="room-name">通道名称</label>
          <input id="room-name" class="text-input" type="text" autocomplete="off" dir="auto"
            placeholder="留空自动命名" aria-describedby="name-hint">
          <p id="name-hint">最多 32 个字符，在接收端公开显示。</p>
        </div>
        <div class="setup-field"><label for="room-code">观看口令</label>
          <input id="room-code" class="text-input" type="text" inputmode="numeric" pattern="${ACCESS_CODE_PATTERN}"
            autocomplete="off" spellcheck="false" aria-describedby="code-hint" placeholder="留空自动生成 8 位数字">
          <p id="code-hint">可自设 1 至 16 位数字（0–9）。</p>
        </div>
        <label class="sound-row">
          <span class="sound-icon" aria-hidden="true">${icon("sound")}</span>
          <span class="sound-copy"><strong>同时分享声音</strong>
          <span id="sound-hint">在 Chrome 中勾选来源音频。</span></span>
          <input id="audio" type="checkbox" role="switch" aria-label="同时分享声音" aria-describedby="sound-hint">
        </label>
        <button id="start" class="action primary start-action" type="submit">${icon("up")}开始投屏${icon("arrow")}</button>
        <div class="notice" id="feedback" role="status" hidden></div>
      </div></form>`, "sender-workspace");
  const form = app.querySelector(".setup-panel");
  const start = document.getElementById("start");
  const audio = document.getElementById("audio");
  const nameField = document.getElementById("room-name");
  const codeField = document.getElementById("room-code");
  const feedback = document.getElementById("feedback");
  const previewName = document.getElementById("preview-name");
  notice(feedback, message);
  form.oninput = event => {
    const field = event.target;
    if (field === nameField) {
      const displayName = nameError(field.value) ? "" : field.value.trim();
      previewName.textContent = displayName || "自动命名的通道";
    }
    if (field.getAttribute("aria-invalid") === "true") {
      field.removeAttribute("aria-invalid");
      field.removeAttribute("aria-errormessage");
      notice(feedback);
    }
  };
  form.onsubmit = async event => {
    event.preventDefault();
    if (start.disabled) return;
    const name = nameField.value.trim();
    const code = codeField.value;
    const invalidName = nameError(nameField.value);
    if (invalidName || (code !== "" && !isAccessCode(code))) {
      const field = invalidName ? nameField : codeField;
      field.setAttribute("aria-invalid", "true");
      field.setAttribute("aria-errormessage", "feedback");
      notice(feedback, invalidName || accessCodeHint, true);
      field.focus();
      return;
    }
    codeField.value = "";
    const capture = captureScreen({ audio: audio.checked });
    for (const control of form.elements) control.disabled = true;
    notice(feedback, "请在 Chrome 中选择要共享的内容。");
    try {
      const stream = await capture;
      // Chrome's native chooser may outlive this page view.
      if (signal.aborted) {
        for (const track of stream.getTracks()) track.stop();
        return;
      }
      notice(feedback, "正在建立投屏通道…");
      const room = await publishScreen(stream, {
        ...(name && { name }), ...(code && { password: code }), signal,
        onEnd: reason => { if (!signal.aborted) sender(reason); },
      });
      if (!signal.aborted) broadcasting(room, signal);
    } catch (error) {
      if (signal.aborted) return;
      codeField.value = code;
      for (const control of form.elements) control.disabled = false;
      notice(feedback, messageFor(error, "无法开始投屏，请重试。"), true);
    }
  };
}

function broadcasting(room, signal) {
  workspace("正在投屏", "将通道名称和观看口令告诉接收端，并保持此页打开。", `
    <section class="panel live-panel"><div class="panel-heading"><div><h2 id="channel-name" dir="auto"></h2><p id="channel-id" class="room-id"></p></div><span class="status">正在共享</span></div>
      <div class="config-block"><h3>观看口令</h3><div class="credential"><output class="code" id="code">••••••••</output>
      <button class="action secondary" id="reveal" aria-pressed="false">显示口令</button>
      <button class="action secondary" id="copy">${icon("copy")}复制口令</button></div>
      <div class="notice" id="feedback" role="status" hidden></div></div>
      <button class="action danger" id="end">${icon("stop")}结束投屏</button></section>`);
  document.getElementById("channel-name").textContent = room.name;
  document.getElementById("channel-id").textContent = `通道编号 ${room.id.slice(0, 8)}`;
  const reveal = document.getElementById("reveal");
  const code = document.getElementById("code");
  reveal.onclick = () => {
    const show = reveal.getAttribute("aria-pressed") === "false";
    reveal.setAttribute("aria-pressed", String(show));
    reveal.textContent = show ? "隐藏口令" : "显示口令";
    code.textContent = show ? room.password : "••••••••";
  };
  const feedback = document.getElementById("feedback");
  document.getElementById("copy").onclick = async () => {
    try {
      await navigator.clipboard.writeText(room.password);
      if (!signal.aborted) notice(feedback, "观看口令已复制。");
    } catch {
      if (!signal.aborted) notice(feedback, "浏览器未允许复制。请点击显示口令，手动复制。", true);
    }
  };
  document.getElementById("end").onclick = async () => {
    const closing = room.stop();
    workspace("正在结束投屏", "本机已停止共享，正在确认通道已关闭。", "");
    const confirmed = await closing;
    if (!signal.aborted) sender(confirmed ? "投屏已结束。" : "本机已停止共享。通道关闭状态暂时无法确认，最迟约 60 秒后会自动下线。");
  };
}

function receiver(message = "") {
  warmReceiverRoute();
  const signal = startView();
  workspace("接收投屏", "选择发送者提供的通道，然后输入观看口令。", `
    <div class="notice" id="feedback" role="status" hidden></div>
    <section class="panel"><div class="panel-heading"><h2>在线通道</h2>
      <button class="action secondary" id="refresh">${icon("refresh")}刷新</button></div>
      <div id="rooms" class="room-list" aria-live="polite">正在查找通道…</div></section>`);
  notice(document.getElementById("feedback"), message);
  const rooms = document.getElementById("rooms");
  const refreshButton = document.getElementById("refresh");
  let lastList;
  let refreshTimer;
  async function refresh() {
    if (refreshButton.disabled || signal.aborted) return;
    clearTimeout(refreshTimer);
    refreshButton.disabled = true;
    try {
      const channels = await listRooms({ signal });
      if (signal.aborted) return;
      const snapshot = JSON.stringify(channels);
      if (snapshot !== lastList) {
        renderRooms(rooms, channels);
        lastList = snapshot;
      }
    } catch (error) {
      if (signal.aborted) return;
      lastList = undefined;
      rooms.innerHTML = '<p class="notice error"></p>';
      rooms.firstChild.textContent = messageFor(error, "暂时无法获取通道，请点击刷新。");
    } finally {
      if (!signal.aborted) {
        refreshButton.disabled = false;
        refreshTimer = setTimeout(refresh, 8000);
      }
    }
  }
  signal.addEventListener("abort", () => clearTimeout(refreshTimer), { once: true });
  refreshButton.onclick = refresh;
  refresh();
}

function renderRooms(list, channels) {
  if (!channels.length) {
    list.innerHTML = `<div class="empty">${icon("screen")}<h3>暂无在线通道</h3>
      <p>发送端开始共享后，通道会出现在这里。</p></div>`;
    return;
  }
  const focusedRoom = document.activeElement?.dataset.roomId;
  const counts = new Map();
  for (const room of channels) counts.set(room.name, (counts.get(room.name) || 0) + 1);
  list.textContent = "";
  for (const room of channels) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "list-item";
    row.dataset.roomId = room.id;
    row.disabled = room.viewers >= room.maxViewers;
    row.innerHTML = `<span class="list-label">${icon("screen")}<strong></strong></span><span class="list-info"><span></span>${icon("arrow")}</span>`;
    const title = row.querySelector("strong");
    title.textContent = room.name;
    title.dir = "auto";
    if (counts.get(room.name) > 1) {
      const idLabel = document.createElement("span");
      idLabel.className = "room-id";
      idLabel.textContent = `通道编号 ${room.id.slice(0, 8)}`;
      title.append(idLabel);
    }
    row.querySelector(".list-info span").textContent = row.disabled ? "通道已满" : `${room.viewers} 人观看`;
    row.onclick = () => joinForm(room);
    list.append(row);
    if (room.id === focusedRoom) row.focus({ preventScroll: true });
  }
}

function joinForm(room, { error, codeToRetry, startedAt } = {}) {
  warmReceiverRoute();
  const signal = startView();
  workspace("加入通道", "输入发送端提供的观看口令。", `
    <form class="panel join-panel" method="post" novalidate><h2 id="join-name" dir="auto"></h2>
      <div class="notice" id="feedback" role="alert" tabindex="-1" hidden></div>
      <label class="field-label" for="join-code">观看口令</label>
      <input id="join-code" class="text-input" type="text" required autocomplete="off"
        autocapitalize="none" spellcheck="false" placeholder="输入观看口令">
      <div class="actions"><button class="action primary" type="submit">${icon("full")}全屏观看</button>
      <button type="button" class="action secondary" id="return-list">返回通道列表</button></div></form>
    <div class="viewer waiting expanded" id="viewer" role="region" aria-label="投屏播放器" tabindex="-1" hidden>
      <video class="viewer-screen" aria-label="实时投屏" playsinline></video>
      <div class="viewer-message" role="status"><strong id="waiting-room" dir="auto"></strong><p id="connection-status"></p>
      <p id="incident-reference" hidden></p></div>
      <div class="tools"><p id="playback-route" role="status" hidden>网页线路</p>
      <p class="fullscreen-help" id="fullscreen-help" role="status" hidden></p>
      <div class="actions"><button class="action" id="play" hidden>${icon("play")}播放</button>
      <button class="action" id="retry-media" hidden>${icon("refresh")}重新连接</button>
      <button class="action" id="full" hidden>${icon("full")}<span>进入全屏</span></button>
      <a class="action" id="chrome-receiver" hidden>用 Chrome 观看</a></div>
      <button class="action" id="leave">离开通道</button></div></div>`);
  document.getElementById("join-name").textContent = room.name;
  document.getElementById("waiting-room").textContent = room.name;
  const form = app.querySelector("form");
  const field = document.getElementById("join-code");
  const feedback = document.getElementById("feedback");
  const viewer = document.getElementById("viewer");
  const video = viewer.querySelector("video");
  const message = viewer.querySelector(".viewer-message");
  const status = document.getElementById("connection-status");
  const incident = document.getElementById("incident-reference");
  const route = document.getElementById("playback-route");
  const full = document.getElementById("full");
  const fullscreenHelp = document.getElementById("fullscreen-help");
  const chromeReceiver = document.getElementById("chrome-receiver");
  const android = /Android/i.test(navigator.userAgent);
  const embeddedAndroid = android && /; wv\)/i.test(navigator.userAgent);
  if (android) {
    // Open only the public receiver route. The viewer enters the code in Chrome.
    chromeReceiver.href = `intent://${location.host}${location.pathname}#receive#Intent;scheme=${location.protocol.slice(0, -1)};package=com.android.chrome;end`;
  }
  const retry = document.getElementById("retry-media");
  const leave = document.getElementById("leave");
  const play = document.getElementById("play");
  const nativeFullscreen = typeof viewer.requestFullscreen === "function" && document.fullscreenEnabled !== false;
  let session;
  let reports;
  let path = "webrtc";
  let sourceGeneration = 0;
  let stopSegments;
  let frameShown = false;
  let nativeFullscreenSeen = false;
  let userPlayNeeded = false;
  let failed = false;
  let noFrameTimer;
  let quietTimer;
  let fullscreenTimer;
  let frameCallback;
  let framePresented = false;
  let attemptedCode;
  let autoRetried = false;
  const repeatFailure = "重试后仍无法直连媒体服务器，请切换网络后重新连接。";
  const unconfirmedRelease = "上一次媒体席位尚未确认释放。请先离开通道，稍后再加入。";

  function showControls() {
    viewer.classList.remove("quiet");
    clearTimeout(quietTimer);
    if (frameShown && document.fullscreenElement === viewer) {
      quietTimer = setTimeout(() => viewer.classList.add("quiet"), 2800);
    }
  }

  function updateFullscreenControl() {
    let label = document.fullscreenElement === viewer ? "退出全屏" : "进入全屏";
    if (!nativeFullscreen) label = viewer.classList.contains("expanded") ? "退出铺满" : "铺满页面";
    full.querySelector("span").textContent = label;
    showControls();
  }

  function clearFullscreenRequest() {
    clearTimeout(fullscreenTimer);
    fullscreenTimer = undefined;
  }

  function explainFullscreen() {
    if (signal.aborted || !frameShown || document.fullscreenElement === viewer) return;
    fullscreenHelp.textContent = android
      ? "当前窗口未进入系统全屏。可用 Chrome 打开本站，再加入通道。"
      : "当前窗口未进入系统全屏。请在独立浏览器窗口中打开本站观看。";
    fullscreenHelp.hidden = false;
    chromeReceiver.hidden = !android;
    showControls();
  }

  function enterNativeFullscreen() {
    clearFullscreenRequest();
    // Some WebView hosts leave the request pending. Keep the picture and let
    // the next tap retry; only fullscreenchange confirms a real transition.
    const timer = setTimeout(requestFailed, 2000);
    fullscreenTimer = timer;
    function requestFailed() {
      if (fullscreenTimer !== timer) return;
      clearFullscreenRequest();
      explainFullscreen();
    }
    try {
      Promise.resolve(viewer.requestFullscreen({ navigationUI: "hide" })).catch(requestFailed);
    } catch {
      requestFailed();
    }
  }

  function firstFrame() {
    if (signal.aborted || failed || frameShown || video.paused || video.readyState < 2 || !video.videoWidth) return;
    frameShown = true;
    clearTimeout(noFrameTimer);
    viewer.classList.remove("waiting");
    message.hidden = play.hidden = retry.hidden = true;
    full.hidden = false;
    route.hidden = path !== "https";
    updateFullscreenControl();
    reports?.reportFirstFrame(path);
    chromeReceiver.hidden = !embeddedAndroid;
    if (!nativeFullscreen) explainFullscreen();
    else if (document.fullscreenElement !== viewer && navigator.userActivation?.isActive) enterNativeFullscreen();
  }

  function observeFrame() {
    if (frameShown || failed || signal.aborted || (!video.srcObject && !video.getAttribute("src"))) return;
    if (framePresented || typeof video.requestVideoFrameCallback !== "function") {
      if (framePresented || video.currentTime > 0 || video.webkitDecodedFrameCount > 0) firstFrame();
      return;
    }
    if (frameCallback !== undefined) return;
    const generation = sourceGeneration;
    frameCallback = video.requestVideoFrameCallback(() => {
      if (generation !== sourceGeneration) return;
      frameCallback = undefined;
      framePresented = true;
      firstFrame();
    });
  }

  function waitForFrame() {
    clearTimeout(noFrameTimer);
    if (path === "https" || !session || frameShown || failed || !play.hidden) return;
    noFrameTimer = setTimeout(() => {
      if (signal.aborted || frameShown || failed || !play.hidden) return;
      reports?.reportNoFrame();
      status.textContent = "媒体连接已建立，仍在等待画面。可以继续等待，或重新连接。";
      retry.hidden = false;
    }, 12000);
  }

  async function startVideo() {
    const generation = sourceGeneration;
    play.hidden = true;
    status.textContent = path === "https" ? "正在通过网页线路接收画面…" : "正在等待投屏画面…";
    waitForFrame();
    try {
      await video.play();
      if (generation === sourceGeneration) observeFrame();
    } catch (cause) {
      if (signal.aborted || failed || frameShown || generation !== sourceGeneration) return;
      clearTimeout(noFrameTimer);
      if (cause.name === "NotAllowedError") {
        if (!userPlayNeeded) {
          userPlayNeeded = true;
          reports?.reportNeedsPlay(path);
        }
        status.textContent = "浏览器需要你确认播放。";
        play.hidden = false;
      } else if (path === "https") {
        fallbackFailed("decode");
      } else {
        status.textContent = "浏览器无法播放这个视频流，请重新连接。";
        retry.hidden = false;
      }
    }
  }

  function attachStream(stream) {
    if (signal.aborted || failed || path !== "webrtc" || video.srcObject === stream) return;
    sourceGeneration++;
    viewer.classList.add("has-stream");
    video.srcObject = stream;
    observeFrame();
    startVideo();
  }

  function fallbackFailed(reason) {
    if (signal.aborted || failed || path !== "https") return;
    reports?.reportFallbackFailure(reason);
    showFailure(reason === "decode"
      ? "浏览器无法播放网页线路的视频。可以重新连接，或用 Chrome 打开。"
      : "网页线路未能继续接收画面。请确认发送端仍在投屏，然后重新连接。");
    if (android) chromeReceiver.hidden = false;
    session?.stop();
  }

  function attachFallback(options) {
    if (signal.aborted || failed) return;
    resetPlayer();
    path = "https";
    userPlayNeeded = false;
    const generation = sourceGeneration;
    progress("https", "正在通过网页线路接收画面…");
    try {
      stopSegments = playSegments(video, options, {
        onFailure(reason) {
          if (generation === sourceGeneration) fallbackFailed(reason);
        },
        onEnded() {
          if (generation === sourceGeneration && !signal.aborted) receiver("投屏已结束。");
        },
        onDecoderStall() {
          if (generation === sourceGeneration) reports?.reportDecoderStall(true);
        },
        onDecoderResume() {
          if (generation === sourceGeneration) reports?.reportDecoderStall(false);
        },
      });
      viewer.classList.add("has-stream");
      observeFrame();
      startVideo();
    } catch {
      fallbackFailed("decode");
    }
  }

  function progress(stage, description) {
    if (signal.aborted || failed || frameShown || !play.hidden || !retry.hidden) return;
    status.dataset.stage = stage;
    status.textContent = autoRetried && stage === "authorizing" ? "正在重新加入通道，建立新的媒体连接…" : description;
  }

  function receiveReporters(authorized) {
    if (reports || signal.aborted) return;
    reports = authorized;
    if (frameShown) reports.reportFirstFrame(path);
    if (userPlayNeeded) reports.reportNeedsPlay(path);
    if (nativeFullscreenSeen) reports.reportFullscreen();
  }

  function resetPlayer() {
    sourceGeneration++;
    stopSegments?.();
    stopSegments = undefined;
    frameShown = false;
    clearTimeout(noFrameTimer);
    clearTimeout(quietTimer);
    clearFullscreenRequest();
    if (frameCallback !== undefined) video.cancelVideoFrameCallback(frameCallback);
    frameCallback = undefined;
    framePresented = false;
    video.srcObject = null;
    viewer.classList.remove("has-stream", "quiet");
    viewer.classList.add("waiting");
    message.hidden = false;
    incident.hidden = true;
    route.hidden = play.hidden = retry.hidden = full.hidden = fullscreenHelp.hidden = chromeReceiver.hidden = true;
  }

  async function reconnect(released) {
    // Keeping the player mounted preserves a fullscreen grant across SFU sessions.
    if (frameShown) startedAt = performance.now();
    resetPlayer();
    progress("releasing", "正在结束上一次媒体连接…");
    if (!await released || signal.aborted) return false;
    autoRetried = true;
    session = reports = undefined;
    path = "webrtc";
    userPlayNeeded = false;
    nativeFullscreenSeen = document.fullscreenElement === viewer;
    await connect(attemptedCode);
    return true;
  }

  function showFailure(reason, canRetry = true) {
    failed = true;
    resetPlayer();
    viewer.classList.add("expanded");
    releaseNativeFullscreen();
    retry.hidden = !canRetry;
    status.textContent = reason;
    if (reports?.diagnosticId) {
      incident.textContent = "排查编号 " + reports.diagnosticId;
      incident.hidden = false;
    }
    (canRetry ? retry : leave).focus({ preventScroll: true });
  }

  async function sessionEnded(reason, code) {
    if (signal.aborted || failed) return;
    if (code === "channel_closed") {
      receiver(reason);
      return;
    }
    if (code === "media_transport_failed" && !autoRetried && session) {
      const retried = await reconnect(session.stop());
      if (retried || signal.aborted) return;
      showFailure(unconfirmedRelease, false);
    } else {
      showFailure(autoRetried && code === "media_transport_failed" ? repeatFailure : reason);
    }
    try {
      const channels = await listRooms({ signal });
      if (!signal.aborted && !channels.some(channel => channel.id === room.id)) receiver("投屏已结束。");
    } catch {
      // If the directory cannot be reached, keep the local recovery controls.
    }
  }

  async function connect(code) {
    startedAt ??= performance.now();
    attemptedCode = code;
    field.value = "";
    form.hidden = true;
    viewer.hidden = false;
    viewer.focus({ preventScroll: true });
    progress("joining", "正在加入通道…");
    try {
      session = await watchRoom(room.id, code, {
        signal, startedAt, routeProbe: warmReceiverRoute(), lastAttempt: autoRetried,
        onAuthorized: receiveReporters, onStream: attachStream, onFallback: attachFallback,
        onProgress: progress, onEnd: sessionEnded,
      });
      if (signal.aborted || failed) { session.stop(); return; }
      receiveReporters(session);
      if (session.transport === "webrtc") attachStream(session.stream);
      if (!frameShown) waitForFrame();
    } catch (cause) {
      if (signal.aborted || retry.disabled) return;
      if (cause.code === "MEDIA_TRANSPORT_FAILED" && !autoRetried) {
        // watchRoom releases its old SFU seat before allowing this retry.
        return reconnect(true);
      }
      if (cause.code === "MEDIA_SEAT_UNCONFIRMED") {
        showFailure(unconfirmedRelease, false);
        return;
      }
      if (cause.code === "BAD_PASSWORD") {
        joinForm(room, { error: cause });
        return;
      }
      if (cause.code === "CHANNEL_GONE" && [404, 410].includes(cause.status)) {
        receiver("投屏已结束。");
        return;
      }
      showFailure(autoRetried && cause.code === "MEDIA_TRANSPORT_FAILED"
        ? repeatFailure
        : messageFor(cause, "建立媒体连接失败，请重新连接。"));
    }
  }

  viewer.addEventListener("pointermove", showControls);
  viewer.addEventListener("pointerdown", () => {
    viewer.classList.add("pointer-controls");
    showControls();
  });
  viewer.addEventListener("keydown", showControls);
  for (const event of ["loadeddata", "playing", "timeupdate", "resize"]) video.addEventListener(event, observeFrame);
  function onKeyDown(event) {
    // Tab can enter the toolbar from outside the viewer.
    viewer.classList.remove("pointer-controls");
    if (event.key === "Escape" && !document.fullscreenElement && frameShown) {
      viewer.classList.remove("expanded");
      updateFullscreenControl();
    }
  }
  function releaseNativeFullscreen() {
    // Detaching also releases hosts whose exitFullscreen() promise stays pending.
    if (document.fullscreenElement !== viewer) return;
    const parent = viewer.parentNode;
    viewer.remove();
    parent.appendChild(viewer);
  }
  function onFullscreenChange() {
    clearFullscreenRequest();
    if (document.fullscreenElement === viewer) {
      // A slow host may grant an earlier request after the media already failed.
      if (!frameShown) {
        releaseNativeFullscreen();
        return;
      }
      fullscreenHelp.hidden = true;
      chromeReceiver.hidden = !embeddedAndroid;
      if (!nativeFullscreenSeen) {
        nativeFullscreenSeen = true;
        reports?.reportFullscreen();
      }
    }
    updateFullscreenControl();
  }
  document.addEventListener("keydown", onKeyDown);
  document.addEventListener("fullscreenchange", onFullscreenChange);
  signal.addEventListener("abort", () => {
    document.removeEventListener("keydown", onKeyDown);
    document.removeEventListener("fullscreenchange", onFullscreenChange);
    clearFullscreenRequest();
    clearTimeout(quietTimer);
    clearTimeout(noFrameTimer);
    if (frameCallback !== undefined) video.cancelVideoFrameCallback(frameCallback);
    stopSegments?.();
    video.srcObject = null;
  }, { once: true });
  document.getElementById("return-list").onclick = () => receiver();
  leave.onclick = () => receiver();
  full.onclick = () => {
    if (document.fullscreenElement === viewer) document.exitFullscreen().catch(() => {});
    else if (nativeFullscreen) {
      viewer.classList.add("expanded");
      enterNativeFullscreen();
    } else {
      viewer.classList.toggle("expanded");
      updateFullscreenControl();
    }
  };
  play.onclick = () => {
    userPlayNeeded = false;
    reports?.reportPlayRequested(path);
    startVideo();
  };
  retry.onclick = async () => {
    const retryStartedAt = performance.now();
    retry.disabled = true;
    status.textContent = "正在重新连接…";
    // A playback error can offer a retry while watchRoom is still negotiating.
    const stop = session?.stop ?? reports?.stop;
    if (stop && !await stop()) {
      if (!signal.aborted) showFailure(unconfirmedRelease, false);
      return;
    }
    if (!signal.aborted) joinForm(room, { codeToRetry: attemptedCode, startedAt: retryStartedAt });
  };
  field.oninput = () => {
    field.removeAttribute("aria-invalid");
    field.removeAttribute("aria-errormessage");
    notice(feedback);
  };
  if (error) {
    field.setAttribute("aria-invalid", "true");
    field.setAttribute("aria-errormessage", "feedback");
    notice(feedback, messageFor(error, "口令不正确，请重试。"), true);
    feedback.focus();
  } else if (codeToRetry !== undefined) {
    connect(codeToRetry);
  } else {
    field.focus({ preventScroll: true });
  }
  form.onsubmit = event => {
    event.preventDefault();
    if (form.hidden) return;
    const code = field.value;
    if (!code) {
      field.setAttribute("aria-invalid", "true");
      field.setAttribute("aria-errormessage", "feedback");
      notice(feedback, "请输入观看口令。", true);
      feedback.focus();
      return;
    }
    connect(code);
  };
}

function navigate() {
  switch (location.hash) {
    case "#send":
      routeProbe?.stop();
      routeProbe = undefined;
      sender();
      break;
    case "#receive": receiver(); break;
    default: warmReceiverRoute(); home();
  }
}

window.addEventListener("hashchange", () => {
  navigate();
  const view = landing.hidden ? app : landing;
  view.querySelector("h1").focus({ preventScroll: true });
  window.scrollTo(0, 0);
});
window.addEventListener("pagehide", () => { routeProbe?.stop(); currentView?.abort(); });
window.addEventListener("offline", () => routeProbe?.stop());
window.addEventListener("online", () => { if (location.hash !== "#send") warmReceiverRoute(); });
window.addEventListener("pageshow", event => { if (event.persisted) navigate(); });
navigate();
document.documentElement.dataset.appReady = "true";
