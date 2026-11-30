// Exercise the installed Chromium 75 with its normal HTTPS certificate checks.
// CDP's local pipe lets the test wait for a real render and a completed API call.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const [binary, url] = process.argv.slice(2);
const version = execFileSync(binary, ["--version"], { encoding: "utf8" }).trim();
assert.match(version, /Chromium 75\./);
const origin = new URL(url).origin;
const tablet = "Mozilla/5.0 (Linux; Android 8.0.0; Tablet; wv) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Version/4.0 Chrome/75.0.3770.101 Safari/537.36";
const profile = await mkdtemp(join(tmpdir(), "cast-legacy-"));
const browser = spawn(binary, ["--headless", "--disable-gpu", "--no-sandbox", "--disable-dev-shm-usage",
  "--no-first-run", "--remote-debugging-pipe", "--user-data-dir=" + profile, "--user-agent=" + tablet,
  "about:blank"], { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
const exited = once(browser, "exit");
const pending = new Map();
const responses = new Map();
let nextId = 0;
let buffer = "";

function command(method, params = {}, sessionId) {
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(method + " timed out")), 15_000);
    pending.set(id, message => {
      clearTimeout(timer);
      if (message.error) reject(new Error(method + ": " + message.error.message));
      else resolve(message.result);
    });
    browser.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + "\0");
  });
}

browser.stdio[4].setEncoding("utf8");
browser.stdio[4].on("data", chunk => {
  // Chromium terminates each UTF-8 CDP message with NUL.
  const messages = (buffer + chunk).split("\0");
  buffer = messages.pop();
  for (const encoded of messages) {
    const message = JSON.parse(encoded);
    if (pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
    } else if (message.method === "Network.responseReceived") {
      const { url: address, status } = message.params.response;
      const { origin: receivedOrigin, pathname } = new URL(address);
      if (receivedOrigin === origin && ["/", "/startup.js", "/app.js", "/api/channels"].includes(pathname)) {
        responses.set(pathname, status);
      }
    }
  }
});

// This function executes inside Chrome 75 and intentionally uses its supported syntax.
function screenState() {
  const has = selector => Boolean(document.querySelector(selector));
  return {
    ready: document.documentElement.getAttribute("data-app-ready") === "true",
    home: has("#home-view:not([hidden])"),
    send: has("#active-view:not([hidden]) #room-name") && has("#start"),
    receive: has("#active-view:not([hidden]) #rooms .empty, #active-view:not([hidden]) #rooms .list-item"),
    fallback: has("#startup-feedback.failed"),
    networkError: (!has("#app") && document.body && document.body.innerText.match(/\bERR_[A-Z_]+\b/) || [])[0],
  };
}

try {
  for (const role of ["home", "send", "receive"]) {
    const { targetId } = await command("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await command("Target.attachToTarget", { targetId, flatten: true });
    await command("Network.enable", {}, sessionId);
    responses.clear();
    const location = new URL(url);
    if (role !== "home") location.hash = role;
    const navigation = await command("Page.navigate", { url: location.href }, sessionId);
    assert.ok(!navigation.errorText, "HTTPS navigation failed: " + navigation.errorText);

    const end = Date.now() + 30_000;
    let state;
    for (;;) {
      const evaluated = await command("Runtime.evaluate", {
        expression: "(" + screenState + ")()", returnByValue: true,
      }, sessionId);
      state = evaluated.result.value;
      if (state?.ready && state[role] && (role !== "receive" || responses.get("/api/channels") === 200)) break;
      if (state?.networkError || Date.now() >= end) {
        throw Error(role + " did not load: " + JSON.stringify({ state, http: Object.fromEntries(responses) }));
      }
      await delay(150);
    }
    console.log(version, role, Object.fromEntries(responses));
    await command("Target.closeTarget", { targetId });
  }
} finally {
  browser.kill();
  await exited;
  await rm(profile, { recursive: true, force: true });
}
