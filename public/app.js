import { captureScreen, listRooms, publishScreen, watchRoom } from "./media.js";

const app = document.getElementById("app");
const guide = document.getElementById("guide");
let currentView;

function icon(name) {
  return `<svg class="icon" aria-hidden="true"><use href="#i-${name}"></use></svg>`;
}

function illustration(role) {
  const base = role === "send" ? "base" : "stand";
  const direction = role === "send" ? "up" : "down";
  return `<div class="art" aria-hidden="true"><div class="illustration">
    <span class="${base}"></span><span class="device"><span class="screen"><i></i></span></span>
    <span class="float-icon">${icon(direction)}</span></div></div>`;
}

function startView() {
  currentView?.abort();
  currentView = new AbortController();
  return currentView.signal;
}

function home() {
  startView();
  document.title = "映渡 · 网页投屏";
  app.innerHTML = `<h1 tabindex="-1">浏览器投屏</h1>
    <p class="intro">分享这台设备的屏幕，或加入一个正在投屏的通道。</p>
    <div class="choices">
      <a class="role-card send" href="#send">${illustration("send")}
        <div class="card-body"><h2>发送端</h2><p>选择要共享的屏幕、窗口或标签页。</p>
        <div class="card-footer">发送屏幕<span class="arrow-disc">${icon("arrow")}</span></div></div></a>
      <a class="role-card receive" href="#receive">${illustration("receive")}
        <div class="card-body"><h2>接收端</h2><p>查找在线通道，输入密码后全屏观看。</p>
        <div class="card-footer">接收投屏<span class="arrow-disc">${icon("arrow")}</span></div></div></a>
    </div><p class="hint">${icon("lock")}观看需要通道密码，结束共享后通道即关闭。</p>`;
}

function workspace(title, subtitle, panel) {
  document.title = `${title} · 映渡`;
  app.innerHTML = `<div class="workspace"><a class="back" href="#home">${icon("back")}返回首页</a>
    <h1 tabindex="-1">${title}</h1><p class="intro">${subtitle}</p>${panel}</div>`;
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

function passwordError(value) {
  const length = [...value].length;
  if (controlCharacter.test(value) || !value.trim()) return "观看密码不能全为空格，也不能含有控制字符。";
  if (length < 6 || length > 64) return "观看密码需要 6 至 64 个字符。";
  return "";
}

function bindPasswordToggle(field, button) {
  function setVisible(show) {
    field.type = show ? "text" : "password";
    button.setAttribute("aria-label", show ? "隐藏密码" : "显示密码");
    button.innerHTML = icon(show ? "eye-off" : "eye");
  }
  button.onclick = () => setVisible(field.type === "password");
  return () => setVisible(false);
}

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
          <span>${icon("lock")}凭密码加入</span></div>
      </aside>
      <div class="setup-controls">
        <h2>准备投屏</h2>
        <div class="setup-field"><label for="room-name">通道名称</label>
          <input id="room-name" class="text-input" type="text" autocomplete="off" dir="auto"
            placeholder="留空自动命名" aria-describedby="name-hint">
          <p id="name-hint">最多 32 个字符，在接收端公开显示。</p>
        </div>
        <div class="setup-field"><label for="room-password">观看密码</label>
          <div class="password-entry"><input id="room-password" class="text-input" type="password"
            autocomplete="new-password" spellcheck="false" autocapitalize="none" aria-describedby="password-hint"
            placeholder="留空自动生成 8 位数字">
            <button class="input-action" id="toggle-password" type="button" aria-label="显示密码" aria-controls="room-password">${icon("eye")}</button></div>
          <p id="password-hint">自设密码为 6 至 64 个字符，可使用中文和空格。</p>
        </div>
        <label class="sound-row">
          <span class="sound-icon" aria-hidden="true">${icon("sound")}</span>
          <span class="sound-copy"><strong>同时分享声音</strong>
          <span id="sound-hint">在 Chrome 中勾选来源音频。</span></span>
          <input id="audio" type="checkbox" role="switch" aria-label="同时分享声音" aria-describedby="sound-hint">
        </label>
        <button id="start" class="action primary start-action" type="submit">${icon("up")}开始投屏${icon("arrow")}</button>
        <div class="notice" id="feedback" role="status" hidden></div>
      </div></form>`);
  const form = app.querySelector(".setup-panel");
  const start = document.getElementById("start");
  const audio = document.getElementById("audio");
  const nameField = document.getElementById("room-name");
  const passwordField = document.getElementById("room-password");
  const toggle = document.getElementById("toggle-password");
  const feedback = document.getElementById("feedback");
  const previewName = document.getElementById("preview-name");
  const hidePassword = bindPasswordToggle(passwordField, toggle);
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
    const password = passwordField.value;
    const invalidName = nameError(nameField.value);
    const invalidPassword = password && passwordError(password);
    if (invalidName || invalidPassword) {
      const field = invalidName ? nameField : passwordField;
      field.setAttribute("aria-invalid", "true");
      field.setAttribute("aria-errormessage", "feedback");
      notice(feedback, invalidName || invalidPassword, true);
      field.focus();
      return;
    }
    hidePassword();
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
        ...(name && { name }), ...(password && { password }), signal,
        onEnd: reason => { if (!signal.aborted) sender(reason); },
      });
      if (!signal.aborted) broadcasting(room, signal);
    } catch (error) {
      if (signal.aborted) return;
      for (const control of form.elements) control.disabled = false;
      notice(feedback, messageFor(error, "无法开始投屏，请重试。"), true);
    }
  };
}

function broadcasting(room, signal) {
  workspace("正在投屏", "将通道名称和观看密码告诉接收端，并保持此页打开。", `
    <section class="panel live-panel"><div class="panel-heading"><div><h2 id="channel-name" dir="auto"></h2><p id="channel-id" class="room-id"></p></div><span class="status">正在共享</span></div>
      <div class="config-block"><h3>观看密码</h3><div class="credential"><output class="code" id="code">••••••••</output>
      <button class="action secondary" id="reveal" aria-pressed="false">显示密码</button>
      <button class="action secondary" id="copy">${icon("copy")}复制密码</button></div>
      <div class="notice" id="feedback" role="status" hidden></div></div>
      <button class="action danger" id="end">${icon("stop")}结束投屏</button></section>`);
  document.getElementById("channel-name").textContent = room.name;
  document.getElementById("channel-id").textContent = `通道编号 ${room.id.slice(0, 8)}`;
  const reveal = document.getElementById("reveal");
  const code = document.getElementById("code");
  reveal.onclick = () => {
    const show = reveal.getAttribute("aria-pressed") === "false";
    reveal.setAttribute("aria-pressed", String(show));
    reveal.textContent = show ? "隐藏密码" : "显示密码";
    code.textContent = show ? room.password : "••••••••";
  };
  const feedback = document.getElementById("feedback");
  document.getElementById("copy").onclick = async () => {
    try {
      await navigator.clipboard.writeText(room.password);
      if (!signal.aborted) notice(feedback, "观看密码已复制。");
    } catch {
      if (!signal.aborted) notice(feedback, "浏览器未允许复制。请点击显示密码，手动复制。", true);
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
  const signal = startView();
  workspace("接收投屏", "选择发送者提供的通道，然后输入观看密码。", `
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
  list.replaceChildren();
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

function joinForm(room) {
  const signal = startView();
  workspace("加入通道", "输入发送端提供的观看密码。", `
    <form class="panel join-panel" method="post" novalidate><h2 id="join-name" dir="auto"></h2>
      <label class="field-label" for="password">观看密码</label>
      <div class="password-entry"><input id="password" class="text-input" type="password" required autocomplete="off" spellcheck="false" autocapitalize="none">
        <button id="show-join-password" class="input-action" type="button" aria-label="显示密码" aria-controls="password">${icon("eye")}</button></div>
      <div class="actions"><button class="action primary" type="submit">${icon("full")}全屏观看</button>
      <button type="button" class="action secondary" id="return-list">返回通道列表</button></div>
      <div class="notice" id="feedback" role="alert" hidden></div></form>
    <div class="viewer" id="viewer" role="region" aria-label="投屏播放器" tabindex="-1" hidden>
      <video class="viewer-screen" aria-label="实时投屏" playsinline></video><div class="viewer-message" role="status">正在连接通道…</div>
      <div class="tools"><div class="actions"><button class="action" id="play" hidden>${icon("play")}播放</button>
      <button class="action" id="full">${icon("full")}<span>进入全屏</span></button></div>
      <button class="action" id="leave">离开通道</button></div></div>`);
  document.getElementById("join-name").textContent = room.name;
  const form = app.querySelector("form");
  const field = document.getElementById("password");
  const hidePassword = bindPasswordToggle(field, document.getElementById("show-join-password"));
  const viewer = document.getElementById("viewer");
  const video = viewer.querySelector("video");
  const status = viewer.querySelector(".viewer-message");
  const feedback = document.getElementById("feedback");
  const full = document.getElementById("full");
  const play = document.getElementById("play");
  let quietTimer;
  let connected = false;
  function showControls() {
    viewer.classList.remove("quiet");
    clearTimeout(quietTimer);
    if (connected && play.hidden && (document.fullscreenElement === viewer || viewer.classList.contains("expanded"))) {
      quietTimer = setTimeout(() => viewer.classList.add("quiet"), 2800);
    }
  }
  function leave(message = "") {
    if (signal.aborted) return;
    if (document.fullscreenElement === viewer) document.exitFullscreen().catch(() => {});
    receiver(message);
  }
  function enterFullscreen() {
    function fillPage() {
      if (signal.aborted || viewer.hidden) return;
      viewer.classList.add("expanded");
      full.querySelector("span").textContent = "退出铺满";
      showControls();
    }
    if (!viewer.requestFullscreen) {
      fillPage();
      return;
    }
    viewer.requestFullscreen().catch(() => {
      // The viewport remains available when native fullscreen is restricted.
      fillPage();
    });
  }
  viewer.addEventListener("pointermove", showControls);
  viewer.addEventListener("pointerdown", showControls);
  viewer.addEventListener("keydown", showControls);
  function exitExpanded() {
    viewer.classList.remove("expanded", "quiet");
    full.querySelector("span").textContent = "进入全屏";
  }
  document.addEventListener("keydown", event => {
    if (event.key === "Escape" && viewer.classList.contains("expanded")) exitExpanded();
  }, { signal });
  document.addEventListener("fullscreenchange", () => {
    full.querySelector("span").textContent = document.fullscreenElement === viewer ? "退出全屏" : "进入全屏";
    showControls();
  }, { signal });
  signal.addEventListener("abort", () => {
    clearTimeout(quietTimer);
    video.srcObject = null;
  }, { once: true });
  document.getElementById("return-list").onclick = () => leave();
  document.getElementById("leave").onclick = () => leave();
  full.onclick = () => {
    if (document.fullscreenElement === viewer) document.exitFullscreen().catch(() => {});
    else if (viewer.classList.contains("expanded")) exitExpanded();
    else enterFullscreen();
  };
  play.onclick = async () => {
    try {
      await video.play();
      play.hidden = status.hidden = true;
      showControls();
    } catch {
      status.textContent = "浏览器暂时无法播放。请重新加入通道。";
      status.hidden = false;
    }
  };
  field.oninput = () => {
    field.removeAttribute("aria-invalid");
    field.removeAttribute("aria-errormessage");
    notice(feedback);
  };
  field.focus({ preventScroll: true });
  form.onsubmit = async event => {
    event.preventDefault();
    if (form.hidden) return;
    const password = field.value;
    const error = password ? passwordError(password) : "请输入观看密码。";
    if (error) {
      field.setAttribute("aria-invalid", "true");
      field.setAttribute("aria-errormessage", "feedback");
      notice(feedback, error, true);
      field.focus();
      return;
    }
    hidePassword();
    field.value = "";
    form.hidden = true;
    viewer.hidden = false;
    viewer.focus({ preventScroll: true });
    notice(feedback);
    enterFullscreen();
    try {
      const session = await watchRoom(room.id, password, { signal, onEnd: leave });
      if (signal.aborted) return;
      connected = true;
      video.srcObject = session.stream;
      status.hidden = true;
      try {
        await video.play();
      } catch {
        if (signal.aborted) return;
        play.hidden = status.hidden = false;
        status.textContent = "点击播放，开始观看投屏。";
      }
      showControls();
    } catch (error) {
      if (signal.aborted) return;
      if (document.fullscreenElement === viewer) await document.exitFullscreen().catch(() => {});
      viewer.hidden = true;
      exitExpanded();
      form.hidden = false;
      if (error.status === 403) {
        field.setAttribute("aria-invalid", "true");
        field.setAttribute("aria-errormessage", "feedback");
      }
      notice(feedback, messageFor(error, "无法加入通道，请重试。"), true);
      field.focus();
    }
  };
}

function navigate() {
  switch (location.hash) {
    case "#send": sender(); break;
    case "#receive": receiver(); break;
    default: home();
  }
}

document.querySelector(".guide-open").onclick = () => guide.showModal();
document.getElementById("close-guide").onclick = () => guide.close();
window.addEventListener("hashchange", () => {
  navigate();
  app.querySelector("h1").focus({ preventScroll: true });
  window.scrollTo(0, 0);
});
window.addEventListener("pagehide", () => currentView?.abort());
window.addEventListener("pageshow", event => { if (event.persisted) navigate(); });
navigate();
