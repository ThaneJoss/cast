// Keep this loader readable by WebViews that cannot parse the application module.
(function () {
  var root = document.documentElement;
  var feedback = document.getElementById("startup-feedback");
  var guide = document.getElementById("guide");
  document.querySelector(".guide-open").onclick = function () {
    if (typeof guide.showModal === "function") guide.showModal();
    else guide.setAttribute("open", "");
  };
  document.getElementById("close-guide").onclick = function () {
    if (typeof guide.close === "function") guide.close();
    else guide.removeAttribute("open");
  };
  document.getElementById("retry-form").onsubmit = function (event) {
    event.preventDefault();
    // A new document also retries failed imports cached by the old module graph.
    window.location.reload();
  };

  function failed(message) {
    document.getElementById("active-view").hidden = true;
    document.getElementById("home-view").hidden = false;
    document.getElementById("startup-message").textContent = message;
    feedback.classList.add("failed");
  }

  var entry = document.createElement("script");
  if (!("noModule" in entry)) {
    failed("当前浏览器不支持投屏组件。请用新版 Chrome 或 Edge 打开本页。");
    return;
  }
  entry.type = "module";
  entry.src = "/app.js";
  function checkReady() {
    if (root.getAttribute("data-app-ready") !== "true") {
      failed("投屏组件未能启动。请重新加载，再选择发送或接收。");
    }
  }
  entry.onload = checkReady;
  entry.onerror = checkReady;
  document.head.appendChild(entry);
})();
