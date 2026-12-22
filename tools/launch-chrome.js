#!/usr/bin/env node
// Starts the bridge (if needed), launches Chrome with a dedicated profile, and
// loads the unpacked YaviControl extension through the supported CDP
// `Extensions.loadUnpacked` command. This is the reliable path on Chrome 137+,
// which removed `--load-extension` from branded Google Chrome builds.

const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");

// In a single-executable build __dirname points inside the bundle, not at a
// real directory, so the extension has to be located relative to the
// executable itself — which is where the installer places it.
const IS_SEA = (() => {
  try {
    return require("node:sea").isSea();
  } catch {
    return false;
  }
})();

const root = IS_SEA ? path.dirname(process.execPath) : path.resolve(__dirname, "..");
const extensionDir = path.join(root, "extension");
const bridgeHost = process.env.YAVICONTROL_HOST || "127.0.0.1";
const bridgePort = Number(process.env.YAVICONTROL_PORT || 32177);
const argv = process.argv.slice(2);
const tempProfile = argv.includes("--temp-profile");
const exitAfterVerify = argv.includes("--exit-after-verify");
const startUrl = readOption("--url") || "about:blank";
const popupScreenshotOption = readOption("--popup-screenshot");

const defaultProfileRoot = process.env.LOCALAPPDATA
  ? path.join(process.env.LOCALAPPDATA, "YaviControl")
  : path.join(os.homedir(), ".yavicontrol");
const profileDir = tempProfile
  ? path.join(os.tmpdir(), `yavicontrol-profile-${Date.now()}-${process.pid}`)
  : path.join(defaultProfileRoot, "ChromeProfile");

let bridgeProcess = null;
let chromeProcess = null;
let cdp = null;
let startupSucceeded = false;
let extensionSessionId = null;

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

main().catch((error) => {
  console.error(error.message || error);
  process.exitCode = 1;
}).finally(async () => {
  if ((!startupSucceeded || exitAfterVerify) && chromeProcess?.pid) {
    killProcessTree(chromeProcess.pid);
  }
  if (tempProfile && (!startupSucceeded || exitAfterVerify || chromeProcess?.exitCode !== null)) {
    removeProfile(profileDir);
  }
});

async function main() {
  if (!fs.existsSync(path.join(extensionDir, "manifest.json"))) {
    throw new Error(`Extension manifest not found: ${extensionDir}`);
  }

  await ensureBridge();

  const chromePath = findChrome();
  fs.mkdirSync(profileDir, { recursive: true });

  chromeProcess = spawn(chromePath, [
    "--remote-debugging-pipe",
    "--enable-unsafe-extension-debugging",
    "--no-first-run",
    "--disable-default-apps",
    "--disable-sync",
    // Suppress the chrome.debugger infobar so trusted input never shifts page
    // geometry, and kill startup bubbles that could cover the page.
    "--silent-debugger-extension-api",
    "--no-default-browser-check",
    "--hide-crash-restore-bubble",
    `--user-data-dir=${profileDir}`,
    startUrl
  ], {
    cwd: os.homedir(),
    detached: !exitAfterVerify,
    stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"],
    windowsHide: false
  });
  await waitForProcessSpawn(chromeProcess, "Chrome");

  chromeProcess.stderr.on("data", (chunk) => {
    const text = String(chunk);
    const isExpectedStartupNoise =
      text.includes("DevTools listening on") ||
      text.includes("registration_request.cc");
    if (!isExpectedStartupNoise) {
      process.stderr.write(chunk);
    }
  });

  chromeProcess.on("exit", (code, signal) => {
    if (!exitAfterVerify) {
      console.error(`Chrome exited with code ${code ?? "null"} signal ${signal ?? "null"}.`);
    }
  });

  cdp = new PipeCdp(chromeProcess.stdio[3], chromeProcess.stdio[4]);
  await cdp.send("Browser.getVersion");
  const extensionLoadStartedAt = Date.now();
  const loaded = await cdp.send("Extensions.loadUnpacked", { path: extensionDir }, 20000);
  const loadedExtensionId = loaded.id || loaded.extensionId || null;
  let health = await waitForExtension(30000, loadedExtensionId, extensionLoadStartedAt);
  extensionSessionId = health.extension.lastHello?.sessionId || null;
  if (!extensionSessionId) {
    throw new Error("The bridge did not assign a session ID to the loaded extension.");
  }
  const capabilities = await postCommand("meta.capabilities", {});
  if (!capabilities.ok || !Array.isArray(capabilities.result?.capabilities)) {
    throw new Error("The extension connected but did not return a valid capability list.");
  }
  const popupScreenshot = popupScreenshotOption
    ? await capturePopupScreenshot(loadedExtensionId, popupScreenshotOption)
    : null;
  if (popupScreenshot) {
    health = await getHealth();
  }

  console.log(JSON.stringify({
    ok: true,
    message: "YaviControl loaded in Chrome and connected to the bridge.",
    extensionId: loadedExtensionId,
    profileDir,
    bridge: health.bridge,
    extension: health.extension,
    capabilities: capabilities.result?.capabilities || [],
    popupScreenshot
  }, null, 2));
  startupSucceeded = true;

  if (exitAfterVerify) {
    return;
  }

  console.log("Keep this launcher running while you want this Chrome profile to stay controllable.");
  await waitForChromeExit();
}

async function ensureBridge() {
  const health = await getHealth().catch(() => null);
  if (health?.ok && health.bridge?.name === "YaviControl") {
    return;
  }
  if (health?.ok) {
    throw new Error(
      `Port ${bridgePort} is occupied by a different service. Set YAVICONTROL_PORT to a free port.`
    );
  }

  bridgeProcess = spawn(process.execPath, [path.join(root, "bridge", "server.js")], {
    cwd: os.homedir(), // Windows locks the folder a program runs in, which would block updates.
    env: { ...process.env, YAVICONTROL_HOST: bridgeHost, YAVICONTROL_PORT: String(bridgePort) },
    detached: true,
    stdio: "ignore",
    windowsHide: true
  });
  bridgeProcess.unref();

  const startedAt = Date.now();
  while (Date.now() - startedAt < 10000) {
    const next = await getHealth().catch(() => null);
    if (next?.ok && next.bridge?.name === "YaviControl") {
      return;
    }
    await delay(250);
  }
  throw new Error("YaviControl bridge did not become healthy within 10 seconds.");
}

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    path.join(os.homedir(), "AppData\\Local\\Google\\Chrome\\Application\\chrome.exe"),
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser"
  ].filter(Boolean);

  const found = candidates.find((candidate) => fs.existsSync(candidate));
  if (!found) {
    throw new Error("Could not find Google Chrome. Set CHROME_PATH to chrome.exe.");
  }
  return found;
}

function waitForProcessSpawn(child, name) {
  return new Promise((resolve, reject) => {
    if (child.pid) {
      resolve();
      return;
    }
    child.once("spawn", resolve);
    child.once("error", (error) => {
      reject(new Error(`${name} could not start: ${error.message}`));
    });
  });
}

async function waitForExtension(timeoutMs, extensionId, loadedAfter) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (chromeProcess?.exitCode !== null) {
      throw new Error(`Chrome exited before the extension connected. Exit code: ${chromeProcess.exitCode}`);
    }

    const health = await getHealth().catch(() => null);
    const hello = health?.extension?.lastHello;
    const helloAt = Date.parse(hello?.at || "");
    if (
      health?.extension?.connected &&
      hello?.name === "YaviControl" &&
      (!extensionId || hello.extensionId === extensionId) &&
      Number.isFinite(helloAt) &&
      helloAt >= loadedAfter
    ) {
      return health;
    }
    await delay(500);
  }
  throw new Error("YaviControl extension did not connect to the bridge within 30 seconds.");
}

function getHealth() {
  return requestJson("GET", "/health");
}

function postCommand(command, params) {
  return requestJson("POST", "/command", {
    command,
    params,
    ...(extensionSessionId ? { sessionId: extensionSessionId } : {})
  });
}

async function capturePopupScreenshot(extensionId, outputOption) {
  if (!extensionId) {
    throw new Error("Cannot capture the popup without a loaded extension ID.");
  }

  const created = await postCommand("tabs.create", {
    url: `chrome-extension://${extensionId}/popup.html`,
    active: true
  });
  if (!created.ok || typeof created.result?.windowId !== "number") {
    throw new Error("Could not open the extension popup preview.");
  }

  await postCommand("windows.update", {
    windowId: created.result.windowId,
    updateInfo: { focused: true, width: 430, height: 680 }
  });
  await delay(1000);

  const interaction = await postCommand("debugger.eval", {
    tabId: created.result.id,
    expression: `(async () => {
      const input = document.querySelector("#bridgeUrl");
      const checkbox = document.querySelector("#autoReconnect");
      const save = document.querySelector("#save");
      const reset = document.querySelector("#reset");
      const reconnect = document.querySelector("#reconnect");
      const runtimeStatus = await chrome.runtime.sendMessage({ type: "status" });
      const testValue = "ws://localhost:45678/ws";
      const settingsHydrated =
        input.value === runtimeStatus.status.bridgeUrl &&
        checkbox.checked === runtimeStatus.status.autoReconnect;
      input.value = testValue;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 2400));
      const editSurvivedPolling = input.value === testValue;
      const actionsProtected = !save.disabled && reconnect.disabled;
      reset.click();
      return {
        settingsHydrated,
        editSurvivedPolling,
        actionsProtected,
        restoredAfterDiscard: input.value === runtimeStatus.status.bridgeUrl
      };
    })()`,
    awaitPromise: true,
    returnByValue: true
  });
  const verification = interaction.result?.result?.value;
  if (
    !interaction.ok ||
    !verification?.settingsHydrated ||
    !verification?.editSurvivedPolling ||
    !verification?.actionsProtected ||
    !verification?.restoredAfterDiscard
  ) {
    throw new Error("Popup interaction verification failed.");
  }

  const captured = await postCommand("tabs.captureVisibleTab", {
    windowId: created.result.windowId,
    options: { format: "png" }
  });
  if (!captured.ok || typeof captured.result !== "string") {
    throw new Error("Could not capture the extension popup preview.");
  }

  const outputPath = path.resolve(root, outputOption);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(
    outputPath,
    Buffer.from(captured.result.replace(/^data:image\/png;base64,/, ""), "base64")
  );
  if (tempProfile && exitAfterVerify) {
    verification.manualReconnectWithAutoDisabled =
      await verifyManualReconnect(`chrome-extension://${extensionId}/popup.html`);
  }
  return { path: outputPath, verification };
}

async function verifyManualReconnect(popupUrl) {
  const targets = await cdp.send("Target.getTargets");
  const target = targets.targetInfos?.find((item) => item.type === "page" && item.url === popupUrl);
  if (!target) {
    throw new Error("Could not find the popup target for reconnect verification.");
  }

  const attached = await cdp.send("Target.attachToTarget", {
    targetId: target.targetId,
    flatten: true
  });
  const reconnectStartedAt = Date.now();
  let result;
  try {
    result = await cdp.send("Runtime.evaluate", {
      expression: `(async () => {
        const before = await chrome.runtime.sendMessage({ type: "status" });
        await chrome.runtime.sendMessage({
          type: "settings",
          bridgeUrl: before.status.bridgeUrl,
          autoReconnect: false
        });
        const reconnect = await chrome.runtime.sendMessage({ type: "reconnect" });
        return {
          autoReconnectDisabled: true,
          manualReconnectStarted: reconnect.status?.connecting === true
        };
      })()`,
      awaitPromise: true,
      returnByValue: true
    }, 10000, attached.sessionId);
  } finally {
    await cdp.send("Target.detachFromTarget", { sessionId: attached.sessionId }).catch(() => {});
  }

  const outcome = result.result?.value;
  if (!outcome?.autoReconnectDisabled || !outcome?.manualReconnectStarted) {
    throw new Error("Manual reconnect did not start while auto reconnect was disabled.");
  }

  const reconnected = await waitForExtension(10000, null, reconnectStartedAt);
  extensionSessionId = reconnected.extension.lastHello?.sessionId || null;
  return Boolean(reconnected.extension?.connected);
}

function requestJson(method, pathname, body) {
  const data = body ? JSON.stringify(body) : "";

  return new Promise((resolve, reject) => {
    const req = http.request({
      host: bridgeHost,
      port: bridgePort,
      path: pathname,
      method,
      headers: data
        ? {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(data)
          }
        : undefined
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        try {
          const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (res.statusCode >= 400) {
            reject(new Error(payload.error?.message || `HTTP ${res.statusCode}`));
            return;
          }
          resolve(payload);
        } catch (error) {
          reject(error);
        }
      });
    });

    req.on("error", reject);
    req.setTimeout(method === "POST" ? 50000 : 5000, () => {
      req.destroy(new Error(`Bridge request timed out: ${method} ${pathname}`));
    });
    if (data) {
      req.write(data);
    }
    req.end();
  });
}

function readOption(name) {
  const prefix = `${name}=`;
  const match = argv.find((item) => item.startsWith(prefix));
  return match ? match.slice(prefix.length) : null;
}

function waitForChromeExit() {
  return new Promise((resolve) => {
    chromeProcess.on("exit", resolve);
  });
}

function shutdown() {
  if (chromeProcess?.pid) {
    killProcessTree(chromeProcess.pid);
  }
  if (tempProfile) {
    removeProfile(profileDir);
  }
  process.exit(0);
}

function killProcessTree(pid) {
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true
    });
    return;
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    // Process already stopped.
  }
}

function removeProfile(profilePath) {
  if (!profilePath.includes("yavicontrol-profile-")) {
    return;
  }

  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      fs.rmSync(profilePath, { recursive: true, force: true });
      return;
    } catch {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
    }
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class PipeCdp {
  constructor(writePipe, readPipe) {
    this.writePipe = writePipe;
    this.readPipe = readPipe;
    this.nextId = 1;
    this.buffer = "";
    this.pending = new Map();

    readPipe.setEncoding("utf8");
    readPipe.on("data", (chunk) => this.handleData(chunk));
    readPipe.on("error", (error) => this.rejectAll(error));
    writePipe.on("error", (error) => this.rejectAll(error));
  }

  send(method, params = {}, timeoutMs = 10000, sessionId = null) {
    const id = this.nextId++;
    const message = JSON.stringify({
      id,
      method,
      params,
      ...(sessionId ? { sessionId } : {})
    }) + "\0";

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command timed out: ${method}`));
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timeout, method });
      this.writePipe.write(message);
    });
  }

  handleData(chunk) {
    this.buffer += chunk;

    while (this.buffer.includes("\0")) {
      const index = this.buffer.indexOf("\0");
      const raw = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 1);
      if (!raw) {
        continue;
      }

      let message;
      try {
        message = JSON.parse(raw);
      } catch {
        continue;
      }

      if (!message.id || !this.pending.has(message.id)) {
        continue;
      }

      const entry = this.pending.get(message.id);
      this.pending.delete(message.id);
      clearTimeout(entry.timeout);

      if (message.error) {
        entry.reject(new Error(`${entry.method} failed: ${message.error.message || JSON.stringify(message.error)}`));
      } else {
        entry.resolve(message.result || {});
      }
    }
  }

  rejectAll(error) {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timeout);
      entry.reject(error);
      this.pending.delete(id);
    }
  }

  close() {
    try {
      this.writePipe.end();
    } catch {
      // Ignore pipe close failures.
    }
    try {
      this.readPipe.destroy();
    } catch {
      // Ignore pipe close failures.
    }
  }
}
