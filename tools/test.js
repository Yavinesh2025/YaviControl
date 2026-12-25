#!/usr/bin/env node

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");
const vm = require("node:vm");
const { spawn, spawnSync } = require("node:child_process");

const root = path.resolve(__dirname, "..");
const checks = {};
let bridgeProcess = null;
let bridgeSpawnError = null;

async function main() {
  testStaticUxContract();
  await testPopupStateManagement();
  await testBackgroundReconnectBehavior();
  await testBrowserCommandsHonorTabId();
  await testStuckCommands();
  await testPopupBoxes();
  await testHiddenWindow();
  await testPagesOffScreen();
  await testMovingPage();
  await testNeverDrawnPage();
  await testHistorySteps();
  await testBridgeHandshakeGate();

  console.log(JSON.stringify({
    ok: true,
    message: "YaviControl regression tests passed.",
    checks
  }, null, 2));
}

function testStaticUxContract() {
  const html = read("extension/popup.html");
  const css = read("extension/styles.css");
  const popup = read("extension/popup.js");
  const background = read("extension/background.js");

  assert(html.includes('<form id="settingsForm">'), "Popup must use a form.");
  assert(html.includes('aria-live="polite"'), "Popup must expose a polite live region.");
  assert(html.includes('aria-describedby="bridgeUrlHelp bridgeUrlError"'), "URL help and error must be associated.");
  assert(css.includes(":focus-visible"), "Popup must show keyboard focus.");
  assert(css.includes("prefers-reduced-motion"), "Popup must respect reduced motion.");
  assert(!popup.includes("setInterval("), "Popup polling must be single-flight.");
  assert(popup.includes("dirty") && popup.includes("savedSettings"), "Popup must track unsaved edits.");
  assert(!background.includes("try { el.click(); }"), "Synthetic click must not double-activate.");
  assert(background.includes("bridgeMessageQueue"), "Extension commands must be serialized.");
  assert(background.includes("INTERNAL_STORAGE_KEYS"), "Automation commands must preserve connection settings.");
  assert(background.includes("CONNECT_TIMEOUT_MS"), "Extension must time out stalled bridge connections.");
  assert(background.includes("BRIDGE_RESPONSE_TIMEOUT_MS"), "Extension must detect silent bridge sockets.");
  assert(background.includes("pulseBridgeKeepAlive"), "Extension must run a heartbeat watchdog.");
  assert(html.includes('id="autoReconnect" type="checkbox" checked disabled'), "Always-on reconnect must be visibly locked.");
  assert(background.includes('method: "Page.captureScreenshot"'), "Screenshots must fall back to CDP readback.");
  checks.staticUxContract = true;
}

async function testPopupStateManagement() {
  const elements = new Map();
  for (const id of [
    "app", "state", "stateLabel", "connectionTitle", "details", "settingsForm",
    "settingsFieldset", "bridgeUrl", "bridgeUrlError", "autoReconnect", "save",
    "reset", "reconnect", "feedback", "copyCommand", "version"
  ]) {
    elements.set(id, new FakeElement(id));
  }

  const saved = {
    connected: false,
    connecting: false,
    bridgeUrl: "ws://127.0.0.1:32177/ws",
    autoReconnect: true,
    lastConnectedAt: null,
    lastError: "WebSocket connection failed."
  };
  const document = {
    visibilityState: "visible",
    querySelector(selector) {
      return elements.get(selector.replace(/^#/, ""));
    },
    addEventListener() {}
  };
  const context = vm.createContext({
    console,
    document,
    window: { addEventListener() {} },
    navigator: { clipboard: { writeText: async () => {} } },
    chrome: {
      runtime: {
        getManifest: () => ({ version: "1.0.0" }),
        sendMessage: async (message) => {
          if (message.type === "status") return { ok: true, status: { ...saved } };
          if (message.type === "settings") {
            saved.bridgeUrl = message.bridgeUrl;
            saved.autoReconnect = true;
            return { ok: true, settings: { ...saved } };
          }
          if (message.type === "reconnect") {
            return { ok: true, status: { ...saved, connecting: true } };
          }
          return { ok: false, error: { message: "Unexpected message." } };
        }
      }
    },
    setTimeout: () => 1,
    clearTimeout: () => {},
    URL,
    Intl,
    Date,
    Event: class Event {
      constructor(type) {
        this.type = type;
      }
    }
  });

  vm.runInContext(read("extension/popup.js"), context, { filename: "popup.js" });
  await flush();
  await flush();

  const bridgeUrl = elements.get("bridgeUrl");
  const autoReconnect = elements.get("autoReconnect");
  const fieldset = elements.get("settingsFieldset");
  const save = elements.get("save");
  const reset = elements.get("reset");
  const reconnect = elements.get("reconnect");

  assert(bridgeUrl.value === saved.bridgeUrl, "Popup must hydrate the saved bridge URL.");
  assert(autoReconnect.checked === true, "Popup must show always-on reconnect as enabled.");
  assert(autoReconnect.disabled === true, "Popup must prevent disabling always-on reconnect.");
  assert(fieldset.disabled === false, "Settings must unlock after hydration.");

  const editedValue = "ws://localhost:45678/ws";
  bridgeUrl.value = editedValue;
  await bridgeUrl.dispatch("input");
  assert(save.disabled === false, "Valid edits must enable Save.");
  assert(reconnect.disabled === true, "Reconnect must not ignore unsaved edits.");

  await context.refreshStatus();
  assert(bridgeUrl.value === editedValue, "Status refresh must not overwrite an edit.");

  await reset.dispatch("click");
  assert(bridgeUrl.value === saved.bridgeUrl, "Discard must restore the saved URL.");
  assert(reconnect.disabled === false, "Reconnect must be available after discarding edits.");

  bridgeUrl.value = "https://example.com/ws";
  context.validateBridgeUrl({ showError: true });
  assert(bridgeUrl.getAttribute("aria-invalid") === "true", "Invalid remote URLs must be marked.");
  assert(elements.get("bridgeUrlError").hidden === false, "Invalid URL feedback must be visible.");
  checks.popupStateManagement = true;
}

async function testBackgroundReconnectBehavior() {
  const sockets = [];
  const stored = {
    bridgeUrl: "ws://127.0.0.1:32177/ws",
    autoReconnect: false
  };

  class FakeWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 3;

    constructor(url) {
      this.url = url;
      this.readyState = FakeWebSocket.CONNECTING;
      this.listeners = new Map();
      this.sent = [];
      sockets.push(this);
    }

    addEventListener(type, listener) {
      this.listeners.set(type, listener);
    }

    close() {
      this.readyState = FakeWebSocket.CLOSED;
      this.listeners.get("close")?.();
    }

    send(payload) {
      this.sent.push(JSON.parse(payload));
    }
  }

  const event = () => ({ addListener() {}, removeListener() {} });
  const chrome = {
    runtime: {
      id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      getManifest: () => ({ version: "1.0.0" }),
      onInstalled: event(),
      onStartup: event(),
      onMessage: event()
    },
    storage: {
      local: {
        async get(defaults) {
          if (Array.isArray(defaults)) {
            return Object.fromEntries(defaults.filter((key) => key in stored).map((key) => [key, stored[key]]));
          }
          return { ...defaults, ...stored };
        },
        async set(values) {
          Object.assign(stored, values);
        }
      }
    },
    alarms: { create() {}, onAlarm: event() },
    tabs: {
      onCreated: event(),
      onUpdated: event(),
      onRemoved: event()
    },
    windows: { onCreated: event() },
    webNavigation: { onCommitted: event() },
    debugger: { onDetach: event(), onEvent: event() },
    action: {
      setBadgeText: async () => {},
      setBadgeBackgroundColor: async () => {},
      setTitle: async () => {}
    }
  };

  const context = vm.createContext({
    console,
    chrome,
    WebSocket: FakeWebSocket,
    URL,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval
  });
  vm.runInContext(read("extension/background.js"), context, { filename: "background.js" });
  await flush();
  await flush();
  await flush();
  assert(sockets.length === 1, "Background must create its initial bridge socket.");
  assert(stored.autoReconnect === true, "Startup must repair a legacy disabled reconnect setting.");

  const firstSocket = sockets[0];
  firstSocket.readyState = FakeWebSocket.OPEN;
  firstSocket.listeners.get("open")?.();
  await flush();
  assert(firstSocket.sent.some((message) => message.type === "hello"), "Open socket must announce the extension.");
  assert(firstSocket.sent.some((message) => message.type === "ping"), "Open socket must send an immediate heartbeat.");

  firstSocket.listeners.get("message")?.({ data: JSON.stringify({ type: "pong", at: new Date().toISOString() }) });
  await flush();
  await flush();
  const activeStatus = await context.handleRuntimeMessage({ type: "status" });
  assert(activeStatus.status.lastBridgeActivityAt, "Heartbeat pong must update bridge activity.");

  await context.handleRuntimeMessage({
    type: "settings",
    bridgeUrl: stored.bridgeUrl,
    autoReconnect: false
  });
  assert(stored.autoReconnect === true, "Always-on reconnect must reject attempts to disable it.");

  await context.handleRuntimeMessage({ type: "reconnect" });
  assert(sockets.length === 2, "Manual reconnect must create a fresh socket.");
  const status = await context.handleRuntimeMessage({ type: "status" });
  assert(status.status.autoReconnect === true, "Status must always report reconnect enabled.");
  assert(status.status.connecting === true, "Forced manual reconnect must report a connecting state.");

  await assertRejects(
    () => context.handleRuntimeMessage({
      type: "settings",
      bridgeUrl: "ws://example.com:32177/ws",
      autoReconnect: true
    }),
    "Remote bridge URL must be rejected."
  );
  context.closeSocket();
  checks.backgroundReconnect = true;
}

// browser_* commands must act on params.tabId when provided (falling back to
// the active tab only when it is omitted), and must fail loudly on a dead
// tabId instead of silently hitting whatever tab the user is looking at.
async function testBrowserCommandsHonorTabId() {
  const tabs = new Map([
    [1, { id: 1, active: true,  status: "complete", url: "https://user.example/", title: "User tab", windowId: 10 }],
    [2, { id: 2, active: false, status: "complete", url: "about:blank", title: "Worker tab", windowId: 10 }]
  ]);
  const updates = [];
  const scriptTargets = [];

  const event = () => ({ addListener() {}, removeListener() {} });
  const chrome = {
    runtime: {
      id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      getManifest: () => ({ version: "1.0.0" }),
      onInstalled: event(),
      onStartup: event(),
      onMessage: event()
    },
    storage: {
      local: {
        async get(defaults) { return Array.isArray(defaults) ? {} : { ...defaults }; },
        async set() {}
      }
    },
    alarms: { create() {}, onAlarm: event() },
    tabs: {
      onCreated: event(),
      onUpdated: event(),
      onRemoved: event(),
      async query(filter) {
        return [...tabs.values()].filter((tab) => !filter.active || tab.active);
      },
      async get(tabId) {
        const tab = tabs.get(tabId);
        if (!tab) throw new Error(`No tab with id: ${tabId}.`);
        return tab;
      },
      async update(tabId, props) {
        updates.push({ tabId, props });
        Object.assign(tabs.get(tabId), props);
        return tabs.get(tabId);
      }
    },
    scripting: {
      async executeScript({ target, func, args }) {
        scriptTargets.push(target.tabId);
        const tab = tabs.get(target.tabId);
        return [{ result: { url: tab.url, title: tab.title, text: `text of tab ${tab.id}` } }];
      }
    },
    windows: { onCreated: event() },
    webNavigation: { onCommitted: event() },
    debugger: { onDetach: event(), onEvent: event() },
    action: {
      setBadgeText: async () => {},
      setBadgeBackgroundColor: async () => {},
      setTitle: async () => {}
    }
  };

  class IdleWebSocket {
    constructor() { this.readyState = 0; }
    addEventListener() {}
    close() {}
    send() {}
  }

  const context = vm.createContext({
    console,
    chrome,
    WebSocket: IdleWebSocket,
    URL,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval
  });
  vm.runInContext(read("extension/background.js"), context, { filename: "background.js" });

  // Explicit tabId → the requested tab, even though tab 1 is active.
  await context.executeCommand("browser_navigate", { url: "https://example.com/worker", tabId: 2 });
  assert(updates.length === 1 && updates[0].tabId === 2,
    "browser_navigate must navigate the requested tabId, not the active tab.");
  assert(tabs.get(1).url === "https://user.example/",
    "browser_navigate with tabId must leave the active tab untouched.");

  const content = await context.executeCommand("browser_get_content", { tabId: 2 });
  assert(scriptTargets.at(-1) === 2 && content.text === "text of tab 2",
    "browser_get_content must read the requested tabId.");

  // No tabId → active tab (existing behavior preserved).
  await context.executeCommand("browser_navigate", { url: "https://example.com/active" });
  assert(updates.at(-1).tabId === 1,
    "browser_navigate without tabId must still target the active tab.");

  // Dead tabId → loud failure, never a silent active-tab fallback.
  await assertRejects(
    () => context.executeCommand("browser_navigate", { url: "https://example.com/", tabId: 99 }),
    "browser_navigate must reject an unknown tabId instead of falling back to the active tab."
  );

  context.closeSocket(); // Its reconnect loop would keep this process alive.
  checks.browserCommandsHonorTabId = true;
}

// One Chrome call that never finished used to block every later command from
// every client, even after Reconnect.
async function testStuckCommands() {
  const bg = await loadBackground();
  const first = bg.open();
  bg.evaluate = () => new Promise(() => {});

  const stuck = bg.send(first, "browser_evaluate", { code: "await new Promise(() => {})" }, 600);
  const waiting = bg.send(first, "browser_get_content", {}, 5000);
  const lookup = await bg.reply(bg.send(first, "browser_list_tabs", {}, 5000));
  assert(lookup.ok, "Tab lookups must be answered while another command is stuck.");
  assert(!bg.answer(stuck), "The stuck command must still be running at this point.");
  const stopped = await bg.reply(stuck);
  assert(!stopped.ok && stopped.error.message.includes("did not finish"), "A stuck command must be stopped and reported.");
  assert((await bg.reply(waiting)).ok, "The next command must run once the stuck one is stopped.");

  bg.send(first, "browser_evaluate", { code: "await new Promise(() => {})" }, 60000);
  await flush();
  await bg.context.handleRuntimeMessage({ type: "reconnect" });
  const second = bg.open();
  const afterReconnect = await bg.reply(bg.send(second, "browser_get_content", {}, 5000), 1000);
  assert(afterReconnect.ok, "Reconnect must clear a stuck command.");

  // Chrome fails a pending debugger call when it is detached. That failure must
  // not turn the stopped click into a synthetic one.
  let failHover;
  bg.onInput.mouseMoved = () => new Promise((resolve, reject) => { failHover = reject; });
  bg.onDetach = () => failHover(new Error("Detached while handling command."));
  const click = await bg.reply(bg.send(second, "browser_click", { x: 5, y: 5 }, 600));
  assert(!click.ok && click.error.message.includes("did not finish"), "A stuck click must be stopped and reported.");
  await delay(20);
  assert(bg.detachCount === 1, "Stopping a stuck debugger call must detach it.");
  assert(!bg.input.includes("mousePressed") && !bg.pageActions.includes("click"), "A stopped click must never reach the page later.");

  bg.context.closeSocket();
  checks.stuckCommands = true;
}

async function testPopupBoxes() {
  const bg = await loadBackground();
  const socket = bg.open();
  bg.onInput.mouseReleased = () => {
    bg.fireDebuggerEvent("Page.javascriptDialogOpening", { type: "confirm", message: "Delete this?" });
    return new Promise(() => {}); // Chrome holds the click until the box is answered.
  };

  const click = await bg.reply(bg.send(socket, "browser_click", { x: 5, y: 5 }, 5000), 1000);
  assert(click.ok && click.result.dialog.message === "Delete this?", "A click that opens a pop-up box must report it.");
  const read = await bg.reply(bg.send(socket, "browser_get_content", {}, 5000), 1000);
  assert(!read.ok && read.error.message.includes("Delete this?"), "Page commands must explain an open pop-up box.");
  const letter = await bg.reply(bg.send(socket, "browser_press_key", { key: "a" }, 5000), 1000);
  assert(!letter.ok, "Only Enter and Escape may answer a pop-up box.");

  const cancel = await bg.reply(bg.send(socket, "browser_press_key", { key: "Escape" }, 5000), 1000);
  assert(cancel.ok && cancel.result.accepted === false, "Escape must cancel a pop-up box.");
  const answer = bg.cdp.find((call) => call.method === "Page.handleJavaScriptDialog");
  assert(answer?.params.accept === false, "The answer must reach Chrome.");
  assert((await bg.reply(bg.send(socket, "browser_get_content", {}, 5000), 1000)).ok, "Page commands must work after the box is answered.");

  bg.context.closeSocket();
  checks.popupBoxes = true;
}

async function testHiddenWindow() {
  const bg = await loadBackground();
  const socket = bg.open();

  bg.visibility = "hidden";
  const click = await bg.reply(bg.send(socket, "browser_click", { x: 5, y: 5 }, 5000));
  assert(click.ok && bg.input.includes("mousePressed"), "Clicks must work while Chrome is hidden.");
  assert(!bg.input.includes("mouseMoved"), "Hidden clicks must skip the hover step that Chrome delays.");
  assert(bg.windowUpdates.length === 0, "Clicks must not pull Chrome to the front.");

  bg.onWindowUpdate = (info) => { if (info.focused) bg.visibility = "visible"; };
  const shot = await bg.reply(bg.send(socket, "browser_screenshot", {}, 5000));
  assert(shot.ok && bg.capturedWhile.join() === "visible", "Screenshots must bring a hidden window forward first.");

  bg.visibility = "hidden";
  bg.onWindowUpdate = () => {};
  const locked = await bg.reply(bg.send(socket, "browser_screenshot", {}, 9000));
  assert(!locked.ok && locked.error.message.includes("could not be brought to the front"), "A window that stays hidden must be explained.");
  assert(bg.capturedWhile.length === 1, "A hidden window must never be captured, because Chrome may not answer.");

  bg.context.closeSocket();
  checks.hiddenWindow = true;
}

// Chrome only draws a tab that is on screen. A call that waits for that drawing
// used to hold the line until its time limit, with every other client behind it.
// Each case has its own fake Chrome, so that they can wait side by side.
async function testPagesOffScreen() {
  const never = () => new Promise(() => {});
  const start = async () => {
    const bg = await loadBackground();
    return { bg, socket: bg.open(), startedAt: Date.now() };
  };
  const early = (startedAt) => Date.now() - startedAt < 6000;

  const backgroundTab = async () => {
    const { bg, socket, startedAt } = await start();
    bg.tab.active = false;
    bg.onCdp["Page.captureScreenshot"] = never;
    const shot = await bg.reply(bg.send(socket, "debugger.command", { method: "Page.captureScreenshot" }, 45000));
    assert(
      !shot.ok && shot.error.message.includes("not drawing this page") && shot.error.message.includes("background"),
      "A raw screenshot of a background tab must be stopped with the reason."
    );
    assert(early(startedAt), "It must be stopped long before its time limit.");
    await delay(20);
    assert(bg.detachCount === 1, "Stopping it must detach the debugger, so that Chrome drops the call.");
    assert((await bg.reply(bg.send(socket, "browser_get_content", {}, 5000))).ok, "The next command must run.");
    bg.context.closeSocket();
  };

  const pageOnScreen = async () => {
    const { bg, socket } = await start();
    bg.onCdp["Page.captureScreenshot"] = never;
    const slow = bg.send(socket, "debugger.command", { tabId: 1, method: "Page.captureScreenshot" }, 5000);
    await delay(3500);
    assert(!bg.answer(slow), "A page that is on screen must keep its full time.");
    assert((await bg.reply(slow)).error.message.includes("did not finish"), "It must still end at its time limit.");

    const limit = (command, params) => bg.context.commandLimitMs(command, params, 45000);
    assert(
      limit("debugger.command", { method: "Page.captureScreenshot" }) === 20000 &&
        limit("tabs.captureVisibleTab", {}) === 20000 &&
        limit("chrome.call", { path: "tabs.captureVisibleTab" }) === 20000,
      "Raw calls that wait for a drawn page must get the short time limit."
    );
    assert(
      limit("debugger.command", { method: "Runtime.evaluate" }) === 44000 &&
        limit("debugger.command", { method: "Input.dispatchMouseEvent", params: { type: "mousePressed" } }) === 44000,
      "Other raw calls must keep the long time limit."
    );
    bg.context.closeSocket();
  };

  const coveredWindow = async () => {
    const { bg, socket, startedAt } = await start();
    bg.visibility = "hidden";
    bg.onInput.mouseWheel = never;
    const wheel = await bg.reply(bg.send(socket, "debugger.command", {
      tabId: 1,
      method: "Input.dispatchMouseEvent",
      params: { type: "mouseWheel", x: 5, y: 5, deltaX: 0, deltaY: 100 }
    }, 45000));
    assert(
      !wheel.ok && wheel.error.message.includes("covered") && early(startedAt),
      "A raw wheel turn in a covered window must be stopped with the reason."
    );
    bg.context.closeSocket();
  };

  const minimizedWindow = async (command, params) => {
    const { bg, socket, startedAt } = await start();
    bg.windowState = "minimized";
    bg.onCapture = never;
    const shot = await bg.reply(bg.send(socket, command, params, 45000));
    assert(
      !shot.ok && shot.error.message.includes("minimized") && early(startedAt),
      `${command} on a minimized window must be stopped with the reason.`
    );
    bg.context.closeSocket();
  };

  // The window was brought forward, and is covered again before Chrome draws it.
  const coveredAgain = async (command, params, hangOn) => {
    const { bg, socket, startedAt } = await start();
    hangOn(bg, () => {
      bg.visibility = "hidden";
      return never();
    });
    const reply = await bg.reply(bg.send(socket, command, params, 19000));
    assert(
      !reply.ok && reply.error.message.includes("could not be brought to the front") && early(startedAt),
      `${command} must say that Chrome is hidden, long before its time limit.`
    );
    await delay(20);
    bg.context.closeSocket();
    return bg;
  };

  const [, , , , , , scrolled] = await Promise.all([
    backgroundTab(),
    pageOnScreen(),
    coveredWindow(),
    minimizedWindow("tabs.captureVisibleTab", { windowId: 10 }),
    minimizedWindow("chrome.call", { path: "tabs.captureVisibleTab", args: [10] }),
    coveredAgain("browser_screenshot", {}, (bg, hang) => { bg.onCapture = hang; }),
    coveredAgain("browser_scroll", { y: 50, trusted: true }, (bg, hang) => { bg.onInput.mouseWheel = hang; })
  ]);
  assert(scrolled.detachCount === 1, "A stopped wheel turn must be dropped, so that it cannot scroll later.");

  checks.pagesOffScreen = true;
}

// Chrome reports a wheel scroll done while the page is still gliding, so a click
// aimed straight away used to land where its target had been.
async function testMovingPage() {
  const bg = await loadBackground();
  const socket = bg.open();
  let stopMoving;
  bg.onPageAction.settle = () => new Promise((resolve) => { stopMoving = resolve; });

  const click = bg.send(socket, "browser_click", { x: 5, y: 5 }, 5000);
  await delay(20);
  assert(stopMoving && bg.input.length === 0, "A click must wait until its target has stopped moving.");
  stopMoving();
  assert((await bg.reply(click)).ok && bg.input.includes("mousePressed"), "A click must go ahead once the page is still.");

  const wheel = bg.send(socket, "browser_scroll", { y: 50, trusted: true }, 5000);
  await delay(20);
  assert(bg.input.includes("mouseWheel") && !bg.answer(wheel), "A real scroll must not report done while the page is moving.");
  stopMoving();
  assert((await bg.reply(wheel)).ok, "A real scroll must report done once the page is still.");

  // The page side of the wait, with an element that glides for 200 ms.
  let top = 400;
  const element = { getBoundingClientRect: () => ({ left: 0, top, width: 50, height: 20 }) };
  bg.context.document = { visibilityState: "visible", querySelector: () => element };
  const settle = async () => {
    const startedAt = Date.now();
    const { value } = await bg.context.pageRunner("settle", { selector: "#ok" }, null);
    return { still: value.still, ms: Date.now() - startedAt };
  };
  const glide = setInterval(() => { top -= 5; }, 5);
  setTimeout(() => clearInterval(glide), 200);
  const glided = await settle();
  assert(glided.still && glided.ms >= 200, "The wait must outlast the movement.");

  const endless = setInterval(() => { top -= 5; }, 5);
  bg.context.document.visibilityState = "hidden";
  assert((await settle()).ms < 50, "A hidden page must not delay clicks.");
  bg.context.document.visibilityState = "visible";
  const restless = await settle();
  clearInterval(endless);
  assert(!restless.still && restless.ms < 3000, "Something that never stops moving must not block clicks for long.");

  bg.context.closeSocket();
  checks.movingPage = true;
}

// Chrome throws real clicks and keys away until it has drawn the page once, and
// still answers that they were handled.
async function testNeverDrawnPage() {
  const bg = await loadBackground();
  const socket = bg.open();
  const never = () => new Promise(() => {});
  let neverDrawn = true;
  let canDraw = true;
  bg.visibility = "hidden";
  bg.onPageAction.neverDrawn = () => ({ hidden: true, neverDrawn });
  bg.onPageAction.waitForDrawing = () => {
    neverDrawn = !canDraw;
    return { drawn: canDraw };
  };
  const steps = async (command, params) => {
    bg.cdp.length = 0;
    const startedAt = Date.now();
    const reply = await bg.reply(bg.send(socket, command, params, 5000));
    const seen = bg.cdp
      .filter(({ method }) => method.startsWith("Input.") || method.startsWith("Emulation."))
      .map(({ params: sent }) => sent.type || (sent.enabled ? "draw" : "drawn"));
    return { reply, first: seen.slice(0, 3).join(), seen, ms: Date.now() - startedAt };
  };
  const mouse = { method: "Input.dispatchMouseEvent", params: { type: "mousePressed", x: 5, y: 5 } };

  for (const [command, params, input] of [
    ["browser_click", { x: 5, y: 5 }, "mousePressed"],
    ["browser_press_key", { key: "Enter" }, "keyDown"],
    ["input.click", { tabId: 1, x: 5, y: 5 }, "mousePressed"],
    ["debugger.command", { tabId: 1, ...mouse }, "mousePressed"]
  ]) {
    neverDrawn = true;
    const { reply, first } = await steps(command, params);
    assert(reply.ok && first === `draw,drawn,${input}`, `${command} must have the page drawn before its input.`);
  }

  const again = await steps("browser_click", { x: 5, y: 5 });
  assert(!again.seen.includes("draw"), "A page that has been drawn must not be drawn again.");
  assert(bg.windowUpdates.length === 0, "Drawing the page must not pull Chrome to the front.");

  neverDrawn = true;
  canDraw = false;
  const key = await steps("browser_press_key", { key: "Enter" });
  assert(
    !key.reply.ok && key.reply.error.message.includes("has not drawn this page") && !key.seen.includes("keyDown"),
    "A key that would be thrown away must be reported, not called done."
  );
  const click = await steps("browser_click", { x: 5, y: 5 });
  assert(
    click.reply.ok && click.reply.result.fallback === "synthetic" && !click.seen.includes("mousePressed"),
    "A click that would be thrown away must be made by script instead."
  );

  // A frame from another site is drawn on its own, but one that hangs must not
  // hold the input up.
  bg.onPageAction.waitForDrawing = () => ({ drawn: true });
  bg.onPageAction.neverDrawn = ({ allFrames }) => ({ hidden: true, neverDrawn: Boolean(allFrames) });
  const frame = await steps("browser_click", { x: 5, y: 5 });
  assert(frame.first === "draw,drawn,mousePressed", "A frame that was never drawn must be drawn before a click.");

  bg.onPageAction.waitForDrawing = ({ allFrames }) => allFrames ? never() : { drawn: true };
  for (const pageNeverDrawn of [true, false]) {
    bg.onPageAction.neverDrawn = ({ allFrames }) =>
      allFrames ? never() : { hidden: true, neverDrawn: pageNeverDrawn };
    const hung = await steps("browser_click", { x: 5, y: 5 });
    assert(
      hung.reply.ok && hung.reply.result.trusted && hung.ms < 2500,
      "A frame that hangs must not hold a click on the page up."
    );
  }

  let framesAsked = false;
  bg.visibility = "visible";
  bg.onPageAction.neverDrawn = ({ allFrames }) => {
    framesAsked ||= Boolean(allFrames);
    return { hidden: false, neverDrawn: false };
  };
  const onScreen = await steps("browser_click", { x: 5, y: 5 });
  assert(
    onScreen.first === "mouseMoved,mousePressed,mouseReleased" && !framesAsked,
    "A page on screen needs no drawing and must not wait for its frames."
  );

  // What must not hold input up, three cases side by side.
  const fresh = async (prepare) => {
    const other = await loadBackground();
    other.visibility = "hidden";
    const line = other.open();
    await prepare(other, line);
    return async (command, params) => {
      other.cdp.length = 0;
      other.pageActions.length = 0;
      const startedAt = Date.now();
      const reply = await other.reply(other.send(line, command, params, 9000), 9000);
      const sent = other.cdp.filter(({ method }) => method.startsWith("Input.")).map((call) => call.params.type);
      return { reply, sent, asked: [...other.pageActions], ms: Date.now() - startedAt, end: () => other.context.closeSocket() };
    };
  };
  const noAnswer = async () => {
    const send = await fresh((other) => { other.onPageAction.neverDrawn = never; });
    const pressed = await send("browser_press_key", { key: "a" });
    assert(
      pressed.reply.ok && pressed.sent.includes("keyDown") && pressed.ms >= 1900 && pressed.ms < 3500,
      "A page that does not answer must hold a key up for a moment only."
    );
    pressed.end();
  };
  const slowAnswer = async () => {
    const send = await fresh((other) => {
      other.onPageAction.neverDrawn = async () => {
        await delay(2400);
        return { hidden: true, neverDrawn: true };
      };
      other.onPageAction.waitForDrawing = () => ({ drawn: true });
    });
    const clicked = await send("browser_click", { x: 5, y: 5 });
    assert(
      clicked.reply.ok && clicked.reply.result.trusted && clicked.asked.includes("waitForDrawing"),
      "A click must wait for a slow page and still have it drawn first."
    );
    clicked.end();
  };
  const knownBox = async () => {
    const send = await fresh((other) => {
      other.onPageAction.neverDrawn = never;
      other.fireDebuggerEvent("Page.javascriptDialogOpening", { type: "confirm", message: "Sure?" });
    });
    for (const [command, params] of [
      ["input.click", { tabId: 1, x: 5, y: 5 }],
      ["debugger.command", { tabId: 1, ...mouse }]
    ]) {
      const { reply, asked, ms } = await send(command, params);
      assert(
        reply.ok && !asked.includes("neverDrawn") && ms < 1000,
        `${command} must not wait for a page that is stopped by a pop-up box.`
      );
    }
    (await send("meta.capabilities", {})).end();
  };
  await Promise.all([noAnswer(), slowAnswer(), knownBox()]);

  // The page side of it.
  let paints = [];
  bg.context.window = bg.context.top = bg.context;
  bg.context.document = { visibilityState: "hidden" };
  bg.context.performance = { getEntriesByName: () => paints };
  bg.context.requestAnimationFrame = (step) => setTimeout(step, 5);
  const ask = async (action) => (await bg.context.pageRunner(action, {}, null)).value;
  assert((await ask("neverDrawn")).neverDrawn, "A hidden page without a first paint has never been drawn.");
  paints = [{ name: "first-contentful-paint" }];
  assert(!(await ask("neverDrawn")).neverDrawn, "A page that was on screen before is ready for input.");
  paints = [];
  assert((await ask("waitForDrawing")).drawn, "The wait must end with the first drawing.");
  const { hidden, neverDrawn: askAgain } = await ask("neverDrawn");
  assert(hidden && !askAgain, "A page must be drawn only once.");

  bg.context.closeSocket();
  checks.neverDrawnPage = true;
}

// Chrome's own Back skips pages that nobody has clicked on, so it went too far.
async function testHistorySteps() {
  const go = async (command, prepare = () => {}) => {
    const bg = await loadBackground();
    const socket = bg.open();
    const steps = [];
    const move = (how) => {
      steps.push(how);
      bg.fireTabUpdate({ status: "loading" });
      bg.tab.url = "https://app.example/moved";
    };
    bg.onHistory = (step) => move(`page ${step}`);
    bg.onTabButton = (way) => move(`button ${way}`);
    bg.onCdp["Page.getNavigationHistory"] = () =>
      ({ currentIndex: 1, entries: [{ id: 5 }, { id: 6 }, { id: 7 }] });
    bg.onCdp["Page.navigateToHistoryEntry"] = () => move(`debugger ${bg.cdp.at(-1).params.entryId}`);
    prepare(bg);
    const startedAt = Date.now();
    const reply = await bg.reply(bg.send(socket, command, {}, 9000), 9000);
    bg.context.closeSocket();
    return {
      reply,
      steps: steps.join(),
      moved: reply.ok && reply.result.url.endsWith("/moved"),
      ms: Date.now() - startedAt
    };
  };
  const refuseScripts = (bg) => {
    bg.onHistoryScript = () => { throw new Error("Frame with ID 0 is showing error page"); };
  };

  const [back, forward, errorPage, hangs, wakesLate, chromePage, firstPage, slowServer] = await Promise.all([
    go("browser_back"),
    go("browser_forward"),
    go("browser_back", refuseScripts),
    go("browser_back", (bg) => { bg.onHistoryScript = () => new Promise(() => {}); }),
    go("browser_forward", (bg) => { bg.onHistoryScript = () => delay(1700); }),
    go("browser_back", (bg) => {
      refuseScripts(bg);
      bg.onAttach = () => { throw new Error("Cannot access a chrome:// URL"); };
    }),
    go("browser_back", (bg) => { bg.onHistory = () => {}; }),
    go("browser_back", (bg) => {
      bg.onHistory = () => {
        bg.tab.status = "loading";
        bg.fireSetOff();
        setTimeout(() => {
          bg.tab.url = "https://app.example/moved";
          bg.tab.status = "complete";
          bg.fireTabUpdate({ status: "complete" });
        }, 2600);
      };
    })
  ]);
  assert(back.moved && back.steps === "page -1", "Back must go exactly one page and report it.");
  assert(forward.moved && forward.steps === "page 1", "Forward must go exactly one page and report it.");
  assert(errorPage.moved && errorPage.steps === "debugger 5", "Back must leave an error page, which runs no scripts.");
  assert(hangs.moved && hangs.steps === "debugger 5", "Back must leave a page that hangs.");
  assert(wakesLate.moved && wakesLate.steps === "debugger 7", "A page that wakes up late must not step a second time.");
  assert(
    chromePage.moved && chromePage.steps === "button back",
    "Chrome's own pages refuse the debugger too, so Back must use the button there."
  );
  assert(
    !firstPage.reply.ok && firstPage.reply.error.message.includes("no page to go back to"),
    "Back on the first page must say so."
  );
  assert(
    slowServer.moved && slowServer.ms >= 2500,
    "Back must wait for a page whose server is slow, not call it missing."
  );
  checks.historySteps = true;
}

// Runs background.js against a fake Chrome whose answers each test can change.
async function loadBackground() {
  const sockets = [];
  const debuggerListeners = [];
  const tabListeners = new Set();
  const setOffListeners = new Set();
  const tab = { id: 1, active: true, status: "complete", url: "https://app.example/", title: "App", windowId: 10 };
  const bg = {
    tab,
    visibility: "visible",
    windowState: "normal",
    evaluate: async () => [{ result: { ok: true, value: null } }],
    onInput: {},
    onCdp: {},
    onPageAction: {},
    onCapture() {},
    onHistory() {},
    onHistoryScript() {},
    onTabButton() {},
    onAttach() {},
    onDetach() {},
    onWindowUpdate() {},
    input: [],
    cdp: [],
    pageActions: [],
    windowUpdates: [],
    capturedWhile: [],
    detachCount: 0
  };

  class FakeWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 3;

    constructor() {
      this.readyState = FakeWebSocket.CONNECTING;
      this.listeners = new Map();
      this.sent = [];
      sockets.push(this);
    }

    addEventListener(type, listener) { this.listeners.set(type, listener); }
    send(payload) { this.sent.push(JSON.parse(payload)); }
    close() {
      this.readyState = FakeWebSocket.CLOSED;
      this.listeners.get("close")?.();
    }
  }

  const event = () => ({ addListener() {}, removeListener() {} });
  const chrome = {
    runtime: {
      id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      getManifest: () => ({ version: "1.0.0" }),
      onInstalled: event(),
      onStartup: event(),
      onMessage: event()
    },
    storage: {
      local: {
        async get(defaults) { return Array.isArray(defaults) ? {} : { ...defaults }; },
        async set() {}
      }
    },
    alarms: { create() {}, onAlarm: event() },
    tabs: {
      onCreated: event(),
      onUpdated: {
        addListener(listener) { tabListeners.add(listener); },
        removeListener(listener) { tabListeners.delete(listener); }
      },
      onRemoved: event(),
      query: async () => [tab],
      get: async () => tab,
      goBack: async () => bg.onTabButton("back"),
      goForward: async () => bg.onTabButton("forward"),
      async captureVisibleTab() {
        bg.capturedWhile.push(bg.visibility);
        return (await bg.onCapture()) ?? "data:image/png;base64,AAAA";
      }
    },
    windows: {
      onCreated: event(),
      get: async () => ({ id: 10, state: bg.windowState }),
      async update(windowId, info) {
        bg.windowUpdates.push(info);
        bg.onWindowUpdate(info);
      }
    },
    scripting: {
      async executeScript({ target, world, func, args = [] }) {
        if (world === "MAIN") return bg.evaluate();
        if (typeof args[0] === "string") { // pageRunner(action, params, expiresAt)
          bg.pageActions.push(args[0]);
          const value = await bg.onPageAction[args[0]]?.(target);
          return [{ result: { ok: true, value: value ?? {} } }];
        }
        if (String(func).includes("history.go")) {
          await bg.onHistoryScript();
          return [{ result: func(...args) }];
        }
        if (typeof args[0] === "number") { // probePoint(x, y)
          return [{ result: { x: args[0], y: args[1], hidden: bg.visibility === "hidden", element: null } }];
        }
        if (String(func).includes("visibilityState")) return [{ result: bg.visibility }];
        return [{ result: { width: 10, height: 10, text: "page text" } }];
      }
    },
    webNavigation: {
      onCommitted: event(),
      onBeforeNavigate: {
        addListener(listener) { setOffListeners.add(listener); },
        removeListener(listener) { setOffListeners.delete(listener); }
      }
    },
    debugger: {
      onDetach: event(),
      onEvent: { addListener(listener) { debuggerListeners.push(listener); } },
      async attach() { return bg.onAttach(); },
      async detach() {
        bg.detachCount += 1;
        bg.onDetach();
      },
      async sendCommand(target, method, params) {
        bg.cdp.push({ method, params });
        if (method.startsWith("Input.")) bg.input.push(params.type);
        return (bg.onCdp[method] ?? bg.onInput[params?.type])?.() ?? {};
      }
    },
    action: {
      setBadgeText: async () => {},
      setBadgeBackgroundColor: async () => {},
      setTitle: async () => {}
    }
  };

  bg.context = vm.createContext({
    console, chrome, WebSocket: FakeWebSocket, URL,
    setTimeout, clearTimeout, setInterval, clearInterval
  });
  bg.context.history = { go: (step) => bg.onHistory(step) };
  vm.runInContext(read("extension/background.js"), bg.context, { filename: "background.js" });
  await flush();
  await flush();
  await flush();

  bg.open = () => {
    const socket = sockets.at(-1);
    socket.readyState = FakeWebSocket.OPEN;
    socket.listeners.get("open")();
    return socket;
  };
  bg.fireTabUpdate = (info) => {
    for (const listener of [...tabListeners]) listener(tab.id, info, tab);
  };
  bg.fireSetOff = () => {
    for (const listener of [...setOffListeners]) listener({ tabId: tab.id, frameId: 0 });
  };
  bg.fireDebuggerEvent = (method, params) => {
    for (const listener of debuggerListeners) listener({ tabId: tab.id }, method, params);
  };
  let counter = 0;
  bg.send = (socket, command, params, timeoutMs) => {
    const id = `test-${++counter}`;
    socket.listeners.get("message")({
      data: JSON.stringify({ id, type: "command", command, params, deadlineAt: Date.now() + timeoutMs })
    });
    return { socket, id, command };
  };
  bg.answer = ({ socket, id }) => socket.sent.find((message) => message.id === id);
  bg.reply = async (sent, withinMs = 6000) => {
    const giveUpAt = Date.now() + withinMs;
    while (Date.now() < giveUpAt) {
      const message = bg.answer(sent);
      if (message) return message;
      await delay(5);
    }
    throw new Error(`${sent.command} got no answer within ${withinMs} ms.`);
  };
  return bg;
}

async function testBridgeHandshakeGate() {
  const port = await findFreePort();
  let output = "";
  bridgeProcess = spawn(process.execPath, [path.join(root, "bridge/server.js")], {
    cwd: root,
    env: { ...process.env, YAVICONTROL_PORT: String(port) },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true
  });
  bridgeProcess.stdout.on("data", (chunk) => { output += String(chunk); });
  bridgeProcess.stderr.on("data", (chunk) => { output += String(chunk); });
  bridgeProcess.on("error", (error) => { bridgeSpawnError = error; });
  await waitForHealth(port, output);

  const denied = await attemptUpgrade(port);
  assert(denied.statusCode === 403, "WebSocket upgrade without an extension Origin must be rejected.");

  const accepted = await attemptUpgrade(
    port,
    "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  );
  assert(accepted.statusCode === 101, "Valid extension Origin must reach the hello gate.");
  const health = await requestJson(port, "/health");
  assert(health.extension.connected === false, "Socket must not count as connected before a valid hello.");

  accepted.socket.write(maskedTextFrame(JSON.stringify({
    type: "hello",
    name: "YaviControl",
    extensionId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    version: "1.0.0",
    capabilities: []
  })));
  await waitForConnectionCount(port, 1);

  const pongPromise = waitForServerJson(
    accepted.socket,
    (message) => message.type === "pong"
  );
  accepted.socket.write(maskedTextFrame(JSON.stringify({
    type: "ping",
    at: new Date().toISOString()
  })));
  const pong = await pongPromise;
  assert(typeof pong.at === "string", "Bridge must acknowledge extension heartbeat pings.");

  const second = await attemptUpgrade(
    port,
    "chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
  );
  second.socket.write(maskedTextFrame(JSON.stringify({
    type: "hello",
    name: "YaviControl",
    extensionId: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    version: "1.0.0",
    capabilities: []
  })));
  const multiHealth = await waitForConnectionCount(port, 2);
  assert(
    multiHealth.extension.sessions.every((session) => session.sessionId),
    "Every connected extension must receive a selectable session ID."
  );

  const ambiguous = await requestRaw(port, "POST", "/command", {
    "Content-Type": "application/json"
  }, JSON.stringify({ command: "meta.capabilities", params: {} }));
  assert(ambiguous.statusCode === 409, "Commands must not guess when multiple sessions are connected.");

  const doctor = spawnSync(process.execPath, [path.join(root, "tools/yavi.js"), "doctor"], {
    cwd: root,
    env: { ...process.env, YAVICONTROL_PORT: String(port) },
    encoding: "utf8",
    windowsHide: true
  });
  assert(doctor.status === 1, "Doctor must require a choice when multiple sessions are connected.");
  assert(doctor.stdout.includes("2 Chrome sessions"), "Doctor must explain the multi-session action.");

  accepted.socket.destroy();
  second.socket.destroy();
  checks.bridgeHandshakeGate = true;
}

class FakeElement {
  constructor(id) {
    this.id = id;
    this.value = "";
    this.checked = false;
    this.disabled = false;
    this.hidden = false;
    this.textContent = "";
    this.dataset = {};
    this.attributes = new Map();
    this.listeners = new Map();
    this.validationMessage = "";
    this.classList = {
      values: new Set(),
      toggle: (name, force) => {
        if (force) this.classList.values.add(name);
        else this.classList.values.delete(name);
      }
    };
  }

  get validity() {
    return { valid: !this.validationMessage };
  }

  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) || [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  async dispatch(type) {
    const event = { type, preventDefault() {} };
    for (const listener of this.listeners.get(type) || []) {
      await listener(event);
    }
  }

  click() {
    return this.dispatch("click");
  }

  focus() {
    this.focused = true;
  }

  setCustomValidity(message) {
    this.validationMessage = message;
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }

  getAttribute(name) {
    return this.attributes.get(name) || null;
  }

  removeAttribute(name) {
    this.attributes.delete(name);
  }
}

function waitForServerJson(socket, predicate, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const timer = setTimeout(() => finish(new Error("Timed out waiting for a bridge WebSocket message.")), timeoutMs);

    function finish(error, value) {
      clearTimeout(timer);
      socket.off("data", onData);
      if (error) reject(error);
      else resolve(value);
    }

    function onData(chunk) {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 2) {
        const first = buffer[0];
        const second = buffer[1];
        const opcode = first & 0x0f;
        const masked = Boolean(second & 0x80);
        let length = second & 0x7f;
        let offset = 2;

        if (length === 126) {
          if (buffer.length < 4) return;
          length = buffer.readUInt16BE(2);
          offset = 4;
        } else if (length === 127) {
          if (buffer.length < 10) return;
          const wide = buffer.readBigUInt64BE(2);
          if (wide > BigInt(Number.MAX_SAFE_INTEGER)) {
            finish(new Error("Bridge WebSocket frame is too large."));
            return;
          }
          length = Number(wide);
          offset = 10;
        }

        let mask;
        if (masked) {
          if (buffer.length < offset + 4) return;
          mask = buffer.subarray(offset, offset + 4);
          offset += 4;
        }
        if (buffer.length < offset + length) return;

        const payload = Buffer.from(buffer.subarray(offset, offset + length));
        buffer = buffer.subarray(offset + length);
        if (mask) {
          for (let index = 0; index < payload.length; index += 1) {
            payload[index] ^= mask[index % 4];
          }
        }
        if (opcode !== 0x1) continue;

        try {
          const message = JSON.parse(payload.toString("utf8"));
          if (predicate(message)) {
            finish(null, message);
            return;
          }
        } catch {
          // Ignore unrelated non-JSON text frames.
        }
      }
    }

    socket.on("data", onData);
  });
}

function attemptUpgrade(port, origin) {
  return new Promise((resolve, reject) => {
    const headers = {
      Connection: "Upgrade",
      Upgrade: "websocket",
      "Sec-WebSocket-Version": "13",
      "Sec-WebSocket-Key": crypto.randomBytes(16).toString("base64")
    };
    if (origin) headers.Origin = origin;
    const request = http.request({
      host: "127.0.0.1",
      port,
      path: "/ws",
      headers
    });
    request.on("upgrade", (response, socket) => {
      resolve({ statusCode: response.statusCode, socket });
    });
    request.on("response", (response) => {
      response.resume();
      resolve({ statusCode: response.statusCode, socket: null });
    });
    request.on("error", reject);
    request.end();
  });
}

function requestJson(port, pathname) {
  return new Promise((resolve, reject) => {
    const request = http.get({ host: "127.0.0.1", port, path: pathname }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        } catch (error) {
          reject(error);
        }
      });
    });
    request.on("error", reject);
  });
}

function requestRaw(port, method, pathname, headers, body) {
  return new Promise((resolve, reject) => {
    const request = http.request({
      host: "127.0.0.1",
      port,
      path: pathname,
      method,
      headers: {
        ...headers,
        "Content-Length": Buffer.byteLength(body)
      }
    }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => resolve({
        statusCode: response.statusCode,
        body: Buffer.concat(chunks).toString("utf8")
      }));
    });
    request.on("error", reject);
    request.end(body);
  });
}

async function waitForConnectionCount(port, count) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < 3000) {
    const health = await requestJson(port, "/health");
    if (health.extension?.connectionCount === count) return health;
    await delay(25);
  }
  throw new Error(`Bridge did not report ${count} connected extension session(s).`);
}

function maskedTextFrame(text) {
  const payload = Buffer.from(text, "utf8");
  const mask = crypto.randomBytes(4);
  let header;
  if (payload.length < 126) {
    header = Buffer.from([0x81, 0x80 | payload.length]);
  } else {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 2);
  }
  const masked = Buffer.alloc(payload.length);
  for (let index = 0; index < payload.length; index += 1) {
    masked[index] = payload[index] ^ mask[index % 4];
  }
  return Buffer.concat([header, mask, masked]);
}

async function waitForHealth(port, output) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < 10000) {
    if (bridgeSpawnError) {
      throw new Error(`Bridge could not start during tests: ${bridgeSpawnError.message}`);
    }
    if (bridgeProcess?.exitCode !== null) {
      throw new Error(`Bridge exited during tests. ${output}`);
    }
    const health = await requestJson(port, "/health").catch(() => null);
    if (health?.ok) return;
    await delay(50);
  }
  throw new Error(`Bridge did not start during tests. ${output}`);
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close((error) => error ? reject(error) : resolve(address.port));
    });
  });
}

async function assertRejects(fn, message) {
  let rejected = false;
  try {
    await fn();
  } catch {
    rejected = true;
  }
  assert(rejected, message);
}

function cleanup() {
  if (!bridgeProcess?.pid) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(bridgeProcess.pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true
    });
    return;
  }
  try {
    process.kill(bridgeProcess.pid, "SIGTERM");
  } catch {
    // Process already stopped.
  }
}

function read(relativePath) {
  return fs.readFileSync(path.join(root, relativePath), "utf8");
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

main().catch((error) => {
  console.error(error.stack || error.message || error);
  process.exitCode = 1;
}).finally(() => {
  cleanup();
  // A failed test can leave timers behind, so do not wait on them forever.
  setTimeout(() => process.exit(), 1000).unref();
});
