// YaviControl — service worker.
//
// Connects to the local YaviControl bridge over WebSocket and executes its
// commands against Chrome. One extension serves two clients:
//   - Claude Code, via the MCP server, using the high-level `browser_*` tools.
//   - Codex / terminal, via the HTTP bridge + CLI, using the low-level
//     `tabs.*` / `windows.*` / `debugger.*` / `chrome.call` command surface.
//
// The connection management, keepalive and reconnect logic come from the
// dependency-free bridge design; the rich page-interaction logic (shadow-DOM
// piercing clicks, trusted CDP clicks, wait/scroll helpers) comes from the
// MCP browser-control design. Both command families dispatch from one switch.

const DEFAULT_SETTINGS = {
  bridgeUrl: "ws://127.0.0.1:32177/ws",
  autoReconnect: true
};
const KEEPALIVE_ALARM = "yavicontrol.keepalive";
const KEEPALIVE_INTERVAL_MS = 20000;
const CONNECT_TIMEOUT_MS = 8000;
const BRIDGE_RESPONSE_TIMEOUT_MS = 35000;
const MIN_RECONNECT_DELAY_MS = 1000;
const MAX_RECONNECT_DELAY_MS = 10000;
// Commands run one at a time, so a stuck Chrome call would block every later
// one. Quick actions get a short limit. The rest run until just before the
// bridge stops waiting, so the caller hears the reason instead of a timeout.
const QUICK_COMMAND_LIMIT_MS = 20000;
const DEFAULT_COMMAND_LIMIT_MS = 44000;
const COMMAND_REPLY_MARGIN_MS = 1000;
// How long a key or a raw press waits for the page to say whether it has been drawn.
// A page that is busy, or stopped by a pop-up box nobody has seen, does not answer.
const PAGE_ANSWER_MS = 2000;
// Chrome only draws a tab that is on screen, and a call that waits for that
// drawing never gives up by itself. Such a call gets this long before the tab
// is looked at, and is looked at again every second after that.
const DRAWING_FIRST_LOOK_MS = 3000;
const DRAWING_NEXT_LOOK_MS = 1000;
const INTERNAL_STORAGE_KEYS = new Set(Object.keys(DEFAULT_SETTINGS));

// High-level tools consumed by Claude Code through the MCP server.
const BROWSER_TOOLS = [
  "browser_navigate",
  "browser_screenshot",
  "browser_get_content",
  "browser_click",
  "browser_type",
  "browser_evaluate",
  "browser_wait_for",
  "browser_scroll",
  "browser_list_tabs",
  "browser_switch_tab",
  "browser_back",
  "browser_forward",
  "browser_press_key"
];

// Low-level Chrome / CDP surface consumed by Codex through the HTTP bridge.
const RAW_COMMANDS = [
  "tabs.query",
  "tabs.create",
  "tabs.update",
  "tabs.remove",
  "tabs.reload",
  "tabs.captureVisibleTab",
  "windows.getAll",
  "windows.create",
  "windows.update",
  "windows.remove",
  "scripting.execute",
  "debugger.attach",
  "debugger.command",
  "debugger.eval",
  "debugger.detach",
  "input.click",
  "input.type",
  "cookies.getAll",
  "history.search",
  "downloads.download",
  "storage.get",
  "storage.set",
  "storage.remove",
  "storage.clear",
  "chrome.call"
];

const CAPABILITIES = ["meta.capabilities", ...BROWSER_TOOLS, ...RAW_COMMANDS];

const QUICK_COMMANDS = new Set([
  "browser_screenshot",
  "browser_get_content",
  "browser_click",
  "browser_type",
  "browser_scroll",
  "browser_press_key",
  "browser_switch_tab"
]);

// Read-only lookups that never touch a page, so they do not wait in line.
const UNQUEUED_COMMANDS = new Set([
  "meta.capabilities",
  "browser_list_tabs",
  "tabs.query",
  "windows.getAll"
]);

// Raw debugger calls that only answer once Chrome has drawn the page. A wheel
// turn is one more, told apart by its type in waitsForDrawing. Each was seen to
// wait without end on a tab that was not on screen.
const DRAWING_METHODS = new Set(["Page.captureScreenshot", "Input.synthesizePinchGesture"]);

// Why Chrome is not drawing a tab, and what a raw caller can do about it.
const NOT_DRAWN = {
  background: {
    why: "its tab is in the background of the window",
    fix: "Make it the active tab first (tabs.update with active true)."
  },
  minimized: {
    why: "its window is minimized",
    fix: "Restore the window first (windows.update with state normal)."
  },
  hidden: {
    why: "its window is covered, or the screen is locked or off",
    fix: "Show the Chrome window first. browser_screenshot brings it forward by itself."
  }
};

const DIALOG_HELP = "Answer it with browser_press_key: Enter accepts, Escape cancels.";

let socket = null;
let reconnectTimer = null;
let reconnectDelayMs = MIN_RECONNECT_DELAY_MS;
let keepAliveTimer = null;
let connectTimeoutTimer = null;
let awaitingPongSince = 0;
let bridgeMessageQueue = Promise.resolve();
let lastStatus = {
  connected: false,
  connecting: false,
  bridgeUrl: DEFAULT_SETTINGS.bridgeUrl,
  lastConnectedAt: null,
  lastDisconnectedAt: null,
  lastBridgeActivityAt: null,
  lastError: null
};

const attachedDebugTargets = new Set();
const activeRuns = new Set();
const openDialogs = new Map(); // tabId -> the alert, confirm or prompt box on it

chrome.debugger.onDetach.addListener((source) => {
  attachedDebugTargets.delete(targetKey(source));
  openDialogs.delete(source.tabId);
});

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (method === "Page.javascriptDialogOpening") {
    const dialog = {
      type: params.type,
      message: String(params.message || "").slice(0, 500),
      defaultPrompt: params.defaultPrompt || ""
    };
    openDialogs.set(source.tabId, dialog);
    // The page is frozen until the box is answered, so stop waiting for it.
    for (const run of activeRuns) {
      if (run.tabId !== source.tabId) continue;
      run.ended = true;
      run.finish({ dialog, note: `${describeDialog(dialog)} ${DIALOG_HELP}` });
    }
  } else if (method === "Page.javascriptDialogClosed") {
    openDialogs.delete(source.tabId);
  }
});

// --- Lifecycle ----------------------------------------------------------

chrome.runtime.onInstalled.addListener(() => {
  void initializeAlwaysOn();
});

chrome.runtime.onStartup.addListener(() => {
  void initializeAlwaysOn();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== KEEPALIVE_ALARM) return;
  if (socket?.readyState === WebSocket.OPEN) {
    pulseBridgeKeepAlive();
  } else {
    void connectToBridge();
  }
});

async function initializeAlwaysOn() {
  const existing = await chrome.storage.local.get(Object.keys(DEFAULT_SETTINGS));
  const updates = {};
  if (existing.bridgeUrl === undefined) updates.bridgeUrl = DEFAULT_SETTINGS.bridgeUrl;
  // Always-on is a product invariant. Repair old profiles and any later attempt
  // to persist the former opt-out state.
  if (existing.autoReconnect !== true) updates.autoReconnect = true;
  if (Object.keys(updates).length > 0) {
    await chrome.storage.local.set(updates);
  }
  ensureKeepAliveAlarm();
  await connectToBridge();
}

function ensureKeepAliveAlarm() {
  // Chrome 120+ supports 30-second alarms. This durable alarm survives service
  // worker suspension and recreates the fast reconnect path when Chrome wakes.
  try {
    chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
  } catch {
    // Tests and very early worker startup can expose only part of the API.
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleRuntimeMessage(message)
    .then(sendResponse)
    .catch((error) => sendResponse({ ok: false, error: serializeError(error) }));
  return true;
});

// Any browser activity wakes the service worker; piggy-back on it to keep the
// bridge connection warm. Each handler is a no-op when already connected.
chrome.tabs.onCreated.addListener(() => void connectToBridge());
chrome.tabs.onUpdated.addListener(() => void connectToBridge());
chrome.windows.onCreated.addListener(() => void connectToBridge());
chrome.webNavigation.onCommitted.addListener(() => void connectToBridge());

// Top-level initialization runs every time Chrome revives this service worker.
void initializeAlwaysOn();

// --- Runtime messages (popup) -------------------------------------------

async function handleRuntimeMessage(message) {
  if (!message || typeof message !== "object") {
    throw new Error("Message must be an object.");
  }

  if (message.type === "status") {
    const settings = await getSettings();
    return {
      ok: true,
      status: { ...lastStatus, ...settings },
      capabilities: CAPABILITIES
    };
  }

  if (message.type === "settings") {
    const previous = await getSettings();
    const next = {
      bridgeUrl: normalizeBridgeUrl(message.bridgeUrl),
      autoReconnect: true
    };
    await chrome.storage.local.set(next);

    if (next.bridgeUrl !== previous.bridgeUrl) {
      reconnectDelayMs = MIN_RECONNECT_DELAY_MS;
      closeSocket();
      await connectToBridge({ force: true });
    } else {
      await connectToBridge();
    }

    return { ok: true, settings: next };
  }

  if (message.type === "reconnect") {
    reconnectDelayMs = MIN_RECONNECT_DELAY_MS;
    closeSocket();
    await connectToBridge({ force: true });
    return { ok: true, status: { ...lastStatus } };
  }

  throw new Error(`Unknown runtime message type: ${message.type}`);
}

async function getSettings() {
  const settings = await chrome.storage.local.get(DEFAULT_SETTINGS);
  return { ...DEFAULT_SETTINGS, ...settings, autoReconnect: true };
}

function normalizeBridgeUrl(raw) {
  const value = String(raw ?? "").trim();
  if (!value) {
    throw new Error("Enter a bridge URL.");
  }

  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("Enter a valid WebSocket URL, such as ws://127.0.0.1:32177/ws.");
  }

  if (parsed.protocol !== "ws:") {
    throw new Error("Bridge URL must start with ws://.");
  }
  if (!["127.0.0.1", "localhost"].includes(parsed.hostname.toLowerCase())) {
    throw new Error("Bridge URL must point to 127.0.0.1 or localhost.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Bridge URL cannot include a username or password.");
  }
  if (parsed.pathname !== "/ws" || parsed.search || parsed.hash) {
    throw new Error("Bridge URL must end with /ws and cannot include a query or fragment.");
  }

  return parsed.toString();
}

// --- Bridge connection --------------------------------------------------

function setActionState(state, errorMessage) {
  const states = {
    connected: { badge: "ON", color: "#15803d", title: "YaviControl: Connected" },
    connecting: { badge: "...", color: "#a16207", title: "YaviControl: Connecting" },
    offline: { badge: "!", color: "#b91c1c", title: "YaviControl: Offline" },
    paused: { badge: "-", color: "#64748b", title: "YaviControl: Auto reconnect paused" }
  };
  const next = states[state] || states.offline;
  const title = errorMessage ? `${next.title}: ${errorMessage}` : next.title;

  Promise.all([
    chrome.action.setBadgeText({ text: next.badge }),
    chrome.action.setBadgeBackgroundColor({ color: next.color }),
    chrome.action.setTitle({ title })
  ]).catch(() => {
    // Action APIs are unavailable in some early service-worker states.
  });
}

async function connectToBridge({ force = false } = {}) {
  const settings = await getSettings();
  lastStatus.bridgeUrl = settings.bridgeUrl;

  if (!settings.autoReconnect && !force) {
    if (!lastStatus.connected) {
      lastStatus.connecting = false;
      setActionState("paused");
    }
    return;
  }

  if (socket && [WebSocket.OPEN, WebSocket.CONNECTING].includes(socket.readyState)) {
    return;
  }

  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  lastStatus = {
    ...lastStatus,
    connected: false,
    connecting: true
  };
  setActionState("connecting");
  dropUnfinishedCommands();

  let nextSocket;
  try {
    nextSocket = new WebSocket(settings.bridgeUrl);
    socket = nextSocket;
  } catch (error) {
    updateDisconnectedStatus(error);
    setActionState("offline", lastStatus.lastError);
    void scheduleReconnect();
    return;
  }

  clearConnectTimeout();
  connectTimeoutTimer = setTimeout(() => {
    recycleSocket(nextSocket, new Error("Bridge connection timed out after " + CONNECT_TIMEOUT_MS + "ms."));
  }, CONNECT_TIMEOUT_MS);

  nextSocket.addEventListener("open", () => {
    if (socket !== nextSocket) return;
    clearConnectTimeout();
    awaitingPongSince = 0;
    const connectedAt = new Date().toISOString();
    lastStatus = {
      ...lastStatus,
      connected: true,
      connecting: false,
      lastConnectedAt: connectedAt,
      lastBridgeActivityAt: connectedAt,
      lastError: null
    };
    reconnectDelayMs = MIN_RECONNECT_DELAY_MS;
    setActionState("connected");
    sendToBridge({
      type: "hello",
      name: "YaviControl",
      extensionId: chrome.runtime.id,
      version: chrome.runtime.getManifest().version,
      capabilities: CAPABILITIES
    });
    startKeepAlive();
  });

  nextSocket.addEventListener("message", (event) => {
    if (socket !== nextSocket) return;
    markBridgeActivity();
    receiveBridgeMessage(event.data, nextSocket);
  });

  nextSocket.addEventListener("error", () => {
    if (socket !== nextSocket) return;
    recycleSocket(nextSocket, new Error("WebSocket connection failed."));
  });

  nextSocket.addEventListener("close", () => {
    if (socket !== nextSocket) return;
    socket = null;
    clearConnectTimeout();
    updateDisconnectedStatus();
    stopKeepAlive();
    setActionState("offline", lastStatus.lastError);
    void scheduleReconnect();
  });
}

function startKeepAlive() {
  stopKeepAlive();
  pulseBridgeKeepAlive();
  keepAliveTimer = setInterval(pulseBridgeKeepAlive, KEEPALIVE_INTERVAL_MS);
}

function pulseBridgeKeepAlive() {
  const activeSocket = socket;
  if (activeSocket?.readyState !== WebSocket.OPEN) return;

  const now = Date.now();
  if (awaitingPongSince && now - awaitingPongSince > BRIDGE_RESPONSE_TIMEOUT_MS) {
    recycleSocket(activeSocket, new Error("Bridge heartbeat timed out; reconnecting."));
    return;
  }

  if (!awaitingPongSince) awaitingPongSince = now;
  const sent = sendToSocket(activeSocket, { type: "ping", at: new Date(now).toISOString() });
  if (!sent) {
    recycleSocket(activeSocket, new Error("Bridge heartbeat could not be sent; reconnecting."));
  }
}

function stopKeepAlive() {
  if (keepAliveTimer) {
    clearInterval(keepAliveTimer);
    keepAliveTimer = null;
  }
  awaitingPongSince = 0;
}

function clearConnectTimeout() {
  if (connectTimeoutTimer) {
    clearTimeout(connectTimeoutTimer);
    connectTimeoutTimer = null;
  }
}

function markBridgeActivity() {
  awaitingPongSince = 0;
  lastStatus = {
    ...lastStatus,
    lastBridgeActivityAt: new Date().toISOString()
  };
}

function recycleSocket(targetSocket, error) {
  if (socket !== targetSocket) return;
  socket = null;
  clearConnectTimeout();
  stopKeepAlive();
  updateDisconnectedStatus(error);
  setActionState("offline", lastStatus.lastError);
  try {
    targetSocket.close();
  } catch {
    // The reconnect scheduler below is the authoritative recovery path.
  }
  void scheduleReconnect();
}

function closeSocket() {
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  clearConnectTimeout();
  stopKeepAlive();
  const previousSocket = socket;
  socket = null;
  if (previousSocket) {
    try {
      previousSocket.close();
    } catch {
      // Ignore close failures during reconnect.
    }
  }
}

async function scheduleReconnect() {
  const settings = await getSettings();
  if (!settings.autoReconnect) {
    if (!lastStatus.connected) {
      setActionState("paused");
    }
    return;
  }
  if (reconnectTimer) {
    return;
  }
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectToBridge();
  }, reconnectDelayMs);
  reconnectDelayMs = Math.min(reconnectDelayMs * 2, MAX_RECONNECT_DELAY_MS);
}

function updateDisconnectedStatus(error) {
  lastStatus = {
    ...lastStatus,
    connected: false,
    connecting: false,
    lastDisconnectedAt: new Date().toISOString(),
    lastError: error
      ? serializeError(error).message
      : (lastStatus.lastError || "Bridge connection closed; reconnecting.")
  };
}

function receiveBridgeMessage(raw, sourceSocket) {
  let message;
  try {
    message = JSON.parse(raw);
  } catch (error) {
    sendToSocket(sourceSocket, {
      type: "error",
      error: {
        message: "Bridge message was not valid JSON.",
        details: serializeError(error)
      }
    });
    return;
  }

  const handle = async () => {
    if (socket !== sourceSocket) return;
    await handleBridgeMessage(message, sourceSocket);
  };
  const reportFailure = (error) => {
    sendToSocket(sourceSocket, { type: "error", error: serializeError(error) });
  };

  if (message.type !== "command" || UNQUEUED_COMMANDS.has(message.command)) {
    void handle().catch(reportFailure);
  } else {
    bridgeMessageQueue = bridgeMessageQueue.then(handle).catch(reportFailure);
  }
}

async function handleBridgeMessage(message, sourceSocket) {
  if (message.type === "pong") {
    return;
  }

  if (message.type === "ping") {
    sendToSocket(sourceSocket, { type: "pong", at: new Date().toISOString() });
    return;
  }

  if (message.type !== "command") {
    sendToSocket(sourceSocket, {
      id: message.id,
      type: "response",
      ok: false,
      error: { message: `Unknown bridge message type: ${message.type}` }
    });
    return;
  }

  const id = message.id;
  try {
    const remainingMs = Number(message.deadlineAt) - Date.now();
    if (Number.isFinite(remainingMs) && remainingMs <= 0) {
      throw new Error("Command expired before the extension could start it.");
    }
    const params = { ...(message.params || {}) };
    const limitMs = commandLimitMs(message.command, params, remainingMs);
    if (message.command === "browser_wait_for") {
      // Let the page report "not found" itself, just before the hard limit.
      params.timeoutMs = Math.min(
        Number(params.timeoutMs) || 10000,
        Math.max(1, limitMs - 500)
      );
    }
    const result = await runWithLimit(message.command, params, limitMs);
    sendToSocket(sourceSocket, { id, type: "response", ok: true, result });
  } catch (error) {
    sendToSocket(sourceSocket, { id, type: "response", ok: false, error: serializeError(error) });
  }
}

function sendToBridge(payload) {
  return sendToSocket(socket, payload);
}

function sendToSocket(targetSocket, payload) {
  if (targetSocket?.readyState !== WebSocket.OPEN) {
    return false;
  }
  try {
    targetSocket.send(JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

// --- Command limits -----------------------------------------------------

function commandLimitMs(command, params, remainingMs) {
  const untilBridgeGivesUp = Number.isFinite(remainingMs)
    ? remainingMs - Math.min(COMMAND_REPLY_MARGIN_MS, remainingMs / 10)
    : DEFAULT_COMMAND_LIMIT_MS;
  // A raw screenshot or wheel turn is as quick as browser_screenshot when it
  // works, so one that hangs must not hold the line for longer either.
  return QUICK_COMMANDS.has(command) || waitsForDrawing(command, params)
    ? Math.min(QUICK_COMMAND_LIMIT_MS, untilBridgeGivesUp)
    : untilBridgeGivesUp;
}

// The raw calls that Chrome throws away on a page it has never drawn.
function startsInput(method, params) {
  const type = (params?.commandParams || params?.params)?.type;
  return (method === "Input.dispatchMouseEvent" && type === "mousePressed") ||
    (method === "Input.dispatchTouchEvent" && type === "touchStart") ||
    (method === "Input.dispatchKeyEvent" && type !== "keyUp");
}

// True for the raw calls that only answer once Chrome has drawn the page: a
// screenshot, a real wheel turn or a pinch.
function waitsForDrawing(command, params) {
  if (command === "tabs.captureVisibleTab") return true;
  if (command === "chrome.call") return params?.path === "tabs.captureVisibleTab";
  if (command !== "debugger.command") return false;
  const method = params?.method || params?.command;
  const type = (params?.commandParams || params?.params)?.type;
  return DRAWING_METHODS.has(method) || (method === "Input.dispatchMouseEvent" && type === "mouseWheel");
}

// Run one command, but let it be ended from outside: by its time limit, by a
// pop-up box on its page, or by a replaced bridge connection. Whatever Chrome
// call it was waiting on is left behind so the next command can start.
async function runWithLimit(command, params, limitMs) {
  const run = {
    tabId: typeof params.tabId === "number" ? params.tabId : null,
    expiresAt: Date.now() + limitMs,
    ended: false
  };
  const endedEarly = new Promise((resolve, reject) => {
    run.finish = resolve;
    run.fail = reject;
  });
  const timer = setTimeout(() => {
    abandonRun(run, new Error(
      `${command} did not finish within ${Math.max(1, Math.round(limitMs / 1000))} seconds, so it was stopped. ` +
      "The page may be busy or showing a pop-up box. Check the page before trying again."
    ));
  }, limitMs);

  activeRuns.add(run);
  try {
    return await Promise.race([executeCommand(command, params, run), endedEarly]);
  } finally {
    run.ended = true;
    clearTimeout(timer);
    activeRuns.delete(run);
  }
}

function abandonRun(run, error) {
  run.ended = true;
  // Detaching is the only way to make Chrome drop a debugger call it is still
  // holding. Otherwise later input on the same tab can queue up behind it.
  const target = { tabId: run.tabId };
  if (attachedDebugTargets.delete(targetKey(target))) {
    chrome.debugger.detach(target).catch(() => {});
  }
  run.fail(error);
}

// A new connection starts with a clear line: nobody is left to hear the answers
// to commands from the old one.
function dropUnfinishedCommands() {
  bridgeMessageQueue = Promise.resolve();
  for (const run of activeRuns) {
    abandonRun(run, new Error("The bridge connection was replaced."));
  }
}

function describeDialog(dialog) {
  return `The page is waiting on a pop-up box (${dialog.type}): "${dialog.message}".`;
}

// --- Command dispatch ---------------------------------------------------

async function executeCommand(command, params, run) {
  if (!command || typeof command !== "string") {
    throw new Error("Command must be a non-empty string.");
  }

  switch (command) {
    // ---- Meta -----------------------------------------------------------
    case "meta.capabilities":
      return { name: "YaviControl", capabilities: CAPABILITIES };

    // ---- High-level browser_* tools (Claude Code / MCP) -----------------
    case "browser_navigate":    return navigate(params, run);
    case "browser_screenshot":  return screenshot(params, run);
    case "browser_get_content": return getContent(params, run);
    case "browser_click":       return click(params, run);
    case "browser_type":        return typeText(params, run);
    case "browser_evaluate":    return evaluate(params, run);
    case "browser_wait_for":    return runInPage("waitFor", params, run);
    case "browser_scroll":      return scroll(params, run);
    case "browser_press_key":   return pressKey(params, run);
    case "browser_list_tabs":   return listTabs();
    case "browser_switch_tab":  return switchTab(params.tabId);
    case "browser_back":        return goBack(params, run);
    case "browser_forward":     return goForward(params, run);

    // ---- Low-level Chrome / CDP surface (Codex / CLI) -------------------
    case "tabs.query":
      return chrome.tabs.query(params.query || params);

    case "tabs.create":
      return chrome.tabs.create(params);

    case "tabs.update":
      return chrome.tabs.update(requireNumber(params.tabId, "tabId"), params.properties || params.update || {});

    case "tabs.remove":
      return chrome.tabs.remove(params.tabIds || params.tabId);

    case "tabs.reload":
      return chrome.tabs.reload(params.tabId, params.reloadProperties || {});

    case "tabs.captureVisibleTab":
      return whileWindowDrawn(run, params.windowId, () =>
        chrome.tabs.captureVisibleTab(params.windowId, params.options || { format: "png" }));

    case "windows.getAll":
      return chrome.windows.getAll(params);

    case "windows.create":
      return chrome.windows.create(params);

    case "windows.update":
      return chrome.windows.update(requireNumber(params.windowId, "windowId"), params.updateInfo || params.update || {});

    case "windows.remove":
      return chrome.windows.remove(requireNumber(params.windowId, "windowId"));

    case "scripting.execute":
      return executeScript(params);

    case "debugger.attach":
      return attachDebugger(params);

    case "debugger.command":
      return sendRawDebuggerCommand(params, run);

    case "debugger.eval":
      return evaluateWithDebugger(params);

    case "debugger.detach":
      return detachDebugger(params);

    case "input.click":
      return clickWithDebugger(params, run);

    case "input.type":
      return typeWithDebugger(params);

    case "cookies.getAll":
      return chrome.cookies.getAll(params);

    case "history.search":
      return chrome.history.search(params);

    case "downloads.download":
      return chrome.downloads.download(params);

    case "storage.get":
      return chrome.storage.local.get(params.keys || params);

    case "storage.set":
      return setAutomationStorage(params.items || params);

    case "storage.remove":
      return removeAutomationStorage(params.keys || params);

    case "storage.clear":
      return clearAutomationStorage();

    case "chrome.call":
      return callChromeApi(params, run);

    default:
      throw new Error(`Unsupported command: ${command}`);
  }
}

// --- Shared tab helpers -------------------------------------------------

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (tab) return tab;
  const all = await chrome.tabs.query({ active: true });
  if (!all[0]) throw new Error("No active tab found.");
  return all[0];
}

async function getActiveTabId() {
  const tab = await getActiveTab();
  if (typeof tab.id !== "number") {
    throw new Error("No active tab is available.");
  }
  return tab.id;
}

// Resolve the tab a browser_* command acts on. tabId is optional; omitting it
// (or passing "active") targets the active tab, mirroring how scripting.execute
// and debugger.* resolve their targets. A dead tabId rejects via chrome.tabs.get
// — acting on the wrong tab is worse than failing loudly.
async function resolveTab(params) {
  const tabId = params?.tabId;
  if (tabId === undefined || tabId === null || tabId === "active") {
    return getActiveTab();
  }
  return chrome.tabs.get(requireNumber(tabId, "tabId"));
}

// Resolve the tab for a command that needs the page itself to respond, which it
// cannot do while a pop-up box is open.
async function resolvePageTab(params, run) {
  const tab = await resolveTab(params);
  if (run) run.tabId = tab.id;
  const dialog = openDialogs.get(tab.id);
  if (dialog) throw new Error(`${describeDialog(dialog)} ${DIALOG_HELP}`);
  return tab;
}

async function pageVisibility(tabId) {
  try {
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => document.visibilityState
    });
    return result;
  } catch {
    return "unknown"; // chrome:// pages and the Web Store refuse scripts.
  }
}

// Chrome stops drawing a window that is minimized or fully covered. Screenshots
// and real wheel events then wait for a frame that never comes, so those two
// bring the window forward first. Clicks and keys work while it is hidden.
async function bringTabIntoView(tab) {
  const isHidden = async () => {
    const visibility = await pageVisibility(tab.id);
    if (visibility !== "unknown") return visibility === "hidden";
    return (await chrome.windows.get(tab.windowId)).state === "minimized";
  };
  const isShownWithin = async (ms) => {
    const giveUpAt = Date.now() + ms;
    while (await isHidden()) {
      if (Date.now() >= giveUpAt) return false;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return true;
  };

  if (!(await isHidden())) return;
  const { state } = await chrome.windows.get(tab.windowId);
  await chrome.windows.update(tab.windowId, { focused: true });
  if (await isShownWithin(1000)) return;

  // Windows can refuse to raise a background app, but it does show one that is
  // restored from minimized.
  await chrome.windows.update(tab.windowId, { state: "minimized" });
  await chrome.windows.update(tab.windowId, { state: state === "minimized" ? "normal" : state });
  if (await isShownWithin(2000)) return;

  throw notShownError();
}

// For browser_screenshot and a trusted browser_scroll, which had the window
// brought forward and still were not drawn.
function notShownError(reason) {
  return new Error(reason === "background"
    ? "The tab went to the background before Chrome had drawn it. Use browser_switch_tab, then try again."
    : "Chrome is hidden and could not be brought to the front (the screen may be locked). " +
      "Show the Chrome window, then try again.");
}

// For the raw calls, which leave the window where it is.
function notDrawnError(call, reason, detached) {
  const { why, fix } = NOT_DRAWN[reason];
  return new Error(
    `${call} was stopped, because Chrome is not drawing this page: ${why}. ${fix}` +
    (detached ? " The debugger was detached from the tab, so emulation settings are back to normal." : "")
  );
}

// Why Chrome is not drawing a tab: a key of NOT_DRAWN, or null when the tab is
// on screen or that cannot be told.
async function whyNotDrawn(tabId) {
  const tab = await chrome.tabs.get(tabId);
  if (!tab.active) return "background";
  const { state } = await chrome.windows.get(tab.windowId);
  if (state === "minimized") return "minimized";
  return (await pageVisibility(tabId)) === "hidden" ? "hidden" : null;
}

// Runs a call that only answers once Chrome has drawn the page. On a tab that
// is not on screen that never happens, and the call would hold up every other
// client until the command's time limit. So after a short wait the tab is
// looked at, and the command is stopped with the reason if Chrome is not
// drawing it. A page that is on screen keeps its full time.
async function whileDrawn(run, tabId, explain, call) {
  if (!run) return call();
  let timer = null;
  let answered = false;
  const look = async () => {
    if (answered || run.ended) return;
    const reason = await whyNotDrawn(tabId).catch(() => null);
    if (answered || run.ended) return;
    if (reason) {
      abandonRun(run, explain(reason));
    } else {
      timer = setTimeout(look, DRAWING_NEXT_LOOK_MS);
    }
  };
  timer = setTimeout(look, DRAWING_FIRST_LOOK_MS);
  try {
    return await call();
  } finally {
    answered = true;
    clearTimeout(timer);
  }
}

// The same for tabs.captureVisibleTab, which is given a window and captures the
// tab that is active in it.
async function whileWindowDrawn(run, windowId, call) {
  const [tab] = await chrome.tabs.query(
    typeof windowId === "number" ? { active: true, windowId } : { active: true, lastFocusedWindow: true }
  ).catch(() => []);
  if (!tab) return call();
  return whileDrawn(run, tab.id, (reason) => notDrawnError("tabs.captureVisibleTab", reason, false), call);
}

function requireNumber(value, name) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${name} must be a number.`);
  }
  return value;
}

function waitForTabComplete(tabId, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timeout);
      chrome.tabs.onUpdated.removeListener(updatedListener);
      chrome.tabs.onRemoved.removeListener(removedListener);
    };
    const finish = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve();
    };
    const timeout = setTimeout(() => {
      finish(new Error(`Navigation did not finish within ${Math.round(timeoutMs / 1000)} seconds.`));
    }, timeoutMs);
    const updatedListener = (id, info) => {
      if (id === tabId && info.status === "complete") {
        finish();
      }
    };
    const removedListener = (id) => {
      if (id === tabId) {
        finish(new Error("The tab was closed before navigation finished."));
      }
    };

    chrome.tabs.onUpdated.addListener(updatedListener);
    chrome.tabs.onRemoved.addListener(removedListener);
    chrome.tabs.get(tabId)
      .then((tab) => {
        if (tab.status === "complete") finish();
      })
      .catch((error) => finish(error));
  });
}

// --- High-level browser_* handlers --------------------------------------

async function navigate(params, run) {
  const url = params?.url;
  if (!url || typeof url !== "string") throw new Error("browser_navigate requires a url.");
  const tab = await resolvePageTab(params, run);
  await chrome.tabs.update(tab.id, { url });
  await waitForTabComplete(tab.id);
  const updated = await chrome.tabs.get(tab.id);
  return { url: updated.url, title: updated.title };
}

// Screenshot scaled so 1 image pixel == 1 CSS pixel. captureVisibleTab returns
// device pixels (dpr × zoom on Windows display scaling), while every click and
// scroll API takes CSS viewport pixels — without this rescale, coordinates read
// off a screenshot land in the wrong place on any non-100% display.
async function screenshot(params, run) {
  const tab = await resolvePageTab(params, run);
  // captureVisibleTab can only capture what is on screen in that window — a
  // background tabId would silently return an image of a different tab.
  if (!tab.active) {
    throw new Error(
      "browser_screenshot can only capture the tab visible in its window. " +
      "Use browser_switch_tab first, or omit tabId to capture the active tab."
    );
  }
  await bringTabIntoView(tab);
  // The window can be covered again, or the screen locked, right after that
  // check. Chrome then never answers the capture.
  const dataUrl = await whileDrawn(run, tab.id, notShownError, async () => {
    try {
      return await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
    } catch (captureError) {
      assertStillRunning(run);
      // Chrome can return "image readback failed" for an otherwise healthy,
      // visible tab (notably after window/profile transitions). CDP captures the
      // same visible viewport from the page surface and is not affected by that
      // compositor readback failure.
      try {
        const captured = await sendDebuggerCommand({
          target: { tabId: tab.id },
          method: "Page.captureScreenshot",
          params: {
            format: "png",
            fromSurface: true,
            captureBeyondViewport: false
          }
        });
        if (!captured?.data) {
          throw new Error("CDP returned no PNG data.");
        }
        return `data:image/png;base64,${captured.data}`;
      } catch (debuggerError) {
        throw new Error(
          `Screenshot capture failed: ${captureError.message}; ` +
          `CDP fallback failed: ${debuggerError.message}`
        );
      }
    }
  });

  let viewport = null;
  try {
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => ({
        width: window.innerWidth,
        height: window.innerHeight,
        devicePixelRatio: window.devicePixelRatio,
        scrollX: Math.round(window.scrollX),
        scrollY: Math.round(window.scrollY)
      })
    });
    viewport = result || null;
  } catch {
    // Non-injectable page (chrome://, Web Store); return the raw capture.
  }
  if (!viewport) {
    return { dataUrl, url: tab.url, viewport: null };
  }

  const scaled = await scaleImageToViewport(dataUrl, viewport.width, viewport.height);
  return {
    dataUrl: scaled.dataUrl,
    url: tab.url,
    viewport: {
      ...viewport,
      imageWidth: scaled.width ?? viewport.width,
      imageHeight: scaled.height ?? viewport.height,
      coordinateSpace: "css-pixels-1-to-1"
    }
  };
}

async function scaleImageToViewport(dataUrl, cssWidth, cssHeight) {
  try {
    const blob = await (await fetch(dataUrl)).blob();
    const bitmap = await createImageBitmap(blob);
    if (bitmap.width === cssWidth && bitmap.height === cssHeight) {
      bitmap.close?.();
      return { dataUrl, width: cssWidth, height: cssHeight };
    }
    const canvas = new OffscreenCanvas(cssWidth, cssHeight);
    const context = canvas.getContext("2d");
    context.drawImage(bitmap, 0, 0, cssWidth, cssHeight);
    bitmap.close?.();
    const out = await canvas.convertToBlob({ type: "image/png" });
    const bytes = new Uint8Array(await out.arrayBuffer());
    let binary = "";
    for (let index = 0; index < bytes.length; index += 0x8000) {
      binary += String.fromCharCode.apply(null, bytes.subarray(index, index + 0x8000));
    }
    return {
      dataUrl: `data:image/png;base64,${btoa(binary)}`,
      width: cssWidth,
      height: cssHeight
    };
  } catch {
    // If scaling fails for any reason, an unscaled screenshot beats no screenshot.
    return { dataUrl, width: null, height: null };
  }
}

async function getContent(params, run) {
  const includeHtml = !!params?.includeHtml;
  const tab = await resolvePageTab(params, run);
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: (includeHtml) => {
      const out = {
        url: location.href,
        title: document.title,
        text: (document.body?.innerText || "").slice(0, 50000)
      };
      if (includeHtml) {
        out.html = document.documentElement.outerHTML.slice(0, 200000);
      }
      return out;
    },
    args: [includeHtml]
  });
  return result;
}

async function evaluate(params, run) {
  const code = params?.code;
  if (!code || typeof code !== "string") throw new Error("browser_evaluate requires code.");
  const tab = await resolvePageTab(params, run);
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    world: "MAIN",
    func: async (src, expiresAt) => {
      try {
        if (expiresAt && Date.now() > expiresAt) {
          throw new Error("The command was stopped before the page could run it.");
        }
        // Runs in the target page's MAIN world; governed by the page CSP, not
        // the extension CSP. Some strict-CSP pages disallow this — use the
        // debugger.eval command for those.
        const fn = new Function(`return (async () => { ${src} })()`);
        const v = await fn();
        return { ok: true, value: JSON.parse(JSON.stringify(v ?? null)) };
      } catch (e) {
        return { ok: false, error: String(e?.message || e) };
      }
    },
    args: [code, run?.expiresAt ?? null]
  });
  if (!result?.ok) throw new Error(result?.error || "evaluate failed");
  return result.value;
}

async function runInPage(action, params, run) {
  const tab = await resolvePageTab(params, run);
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: pageRunner,
    args: [action, params, run?.expiresAt ?? null]
  });
  if (!result?.ok) throw new Error(result?.error || `${action} failed`);
  return result.value;
}

// Click: works on any element on any website. Strategy is chosen by mode:
//   auto (default) -> trusted CDP click (real isTrusted input, correct
//                     hit-testing, works inside cross-origin iframes); falls
//                     back to the in-page synthetic click if the debugger is
//                     unavailable (DevTools open, restricted page).
//   trusted        -> CDP only; synthetic -> in-page only.
//   allFrames=true -> find one unambiguous frame, then synthetic-click there.
async function click(params, run) {
  const tab = await resolvePageTab(params, run);

  if (params.allFrames) {
    if (!params.selector) {
      throw new Error("allFrames click requires a selector.");
    }
    const probes = await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      func: pageRunner,
      args: ["find", params, null]
    });
    const matches = probes.filter((probe) => probe.result?.ok && probe.result.value?.found);
    if (matches.length === 0) {
      throw new Error(`No frame contains an element matching: ${params.selector}`);
    }
    if (matches.length > 1) {
      throw new Error(
        `More than one frame contains "${params.selector}". Use a more specific selector.`
      );
    }
    assertStillRunning(run);
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id, frameIds: [matches[0].frameId] },
      func: pageRunner,
      args: ["click", params, run?.expiresAt ?? null]
    });
    if (!result?.ok) throw new Error(result?.error || "click failed");
    return { ...result.value, frameId: matches[0].frameId };
  }

  const mode = params.mode
    ? String(params.mode)
    : params.trusted === true ? "trusted"
    : params.trusted === false ? "synthetic"
    : "auto";

  if (mode === "synthetic") return syntheticClick(tab, params, run);

  try {
    return await trustedClick(tab, params, run);
  } catch (error) {
    const message = String(error?.message || error);
    // Selector/coordinate misses fail identically both ways — don't retry those.
    // A stopped command must not come back as a second, synthetic click either.
    if (run?.ended || mode !== "auto" || /No element matches|requires either selector/.test(message)) {
      throw error;
    }
    const result = await syntheticClick(tab, params, run);
    return { ...result, fallback: "synthetic", trustedError: message };
  }
}

async function syntheticClick(tab, params, run) {
  await waitUntilStill(tab.id, params, run);
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: pageRunner,
    args: ["click", params, run?.expiresAt ?? null]
  });
  if (!result?.ok) throw new Error(result?.error || "click failed");
  return result.value;
}

// Real-input click via the Chrome debugger protocol. Produces isTrusted=true
// events that strict sites (reCAPTCHA, Stripe, Turnstile) require. The
// debugger stays attached afterwards (pass detach=true to release it): on
// profiles without --silent-debugger-extension-api the debugger infobar
// resizes the viewport, so attach-once keeps screenshot and click geometry
// consistent for the whole session.
async function trustedClick(tab, params, run) {
  const target = { tabId: tab.id };
  const button = params.button || "left";
  const clickCount = Math.max(1, Math.min(3, params.clickCount || 1));
  const modifiers = cdpModifierMask(params.modifiers);

  await attachDebugger({ target });
  try {
    await drawBeforeInput(target, run, true);
    // Locate AFTER attaching so any infobar-induced layout shift is included.
    await waitUntilStill(tab.id, params, run);
    let coords;
    if (typeof params.x === "number" && typeof params.y === "number") {
      coords = { x: params.x, y: params.y };
    } else if (params.selector) {
      coords = await locateSelectorCenter(tab.id, params.selector);
    } else {
      throw new Error("click requires either selector or x+y");
    }

    const probe = await probePoint(tab.id, coords.x, coords.y).catch(() => null);
    if (probe) coords = { x: probe.x, y: probe.y };

    const base = { x: coords.x, y: coords.y, button, modifiers };
    // On a hidden page Chrome holds the hover step back for 5 seconds, while the
    // click itself lands at once.
    if (!probe?.hidden) {
      await sendInput(run, target, "Input.dispatchMouseEvent", {
        ...base, type: "mouseMoved", button: "none"
      });
    }
    for (let count = 1; count <= clickCount; count += 1) {
      await sendInput(run, target, "Input.dispatchMouseEvent", {
        ...base, type: "mousePressed", clickCount: count
      });
      await sendInput(run, target, "Input.dispatchMouseEvent", {
        ...base, type: "mouseReleased", clickCount: count
      });
    }
    return {
      trusted: true,
      at: coords,
      button,
      clickCount,
      elementAtPoint: probe?.element || null
    };
  } finally {
    if (params.detach === true) {
      try { await chrome.debugger.detach(target); } catch {}
      attachedDebugTargets.delete(targetKey(target));
    }
  }
}

// Wait for the spot at a selector or point to stop moving. This is best effort:
// Chrome refuses scripts on its own pages, where a click can still go ahead.
async function waitUntilStill(tabId, spot, run) {
  await chrome.scripting.executeScript({
    target: { tabId },
    func: pageRunner,
    args: ["settle", spot, run?.expiresAt ?? null]
  }).catch(() => {});
}

async function locateSelectorCenter(tabId, selector) {
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId },
    func: (sel) => {
      function deepQuery(root, s) {
        if (!root) return null;
        const direct = root.querySelector?.(s);
        if (direct) return direct;
        const all = root.querySelectorAll?.("*") || [];
        for (const el of all) {
          if (el.shadowRoot) {
            const found = deepQuery(el.shadowRoot, s);
            if (found) return found;
          }
        }
        return null;
      }
      const el = deepQuery(document, sel);
      if (!el) return { ok: false, error: `No element matches: ${sel}` };
      // "instant" so a smooth-scroll page cannot leave the rect mid-animation.
      el.scrollIntoView({ behavior: "instant", block: "center", inline: "center" });
      const r = el.getBoundingClientRect();
      return { ok: true, value: { x: r.left + r.width / 2, y: r.top + r.height / 2 } };
    },
    args: [selector]
  });
  if (!result?.ok) throw new Error(result?.error || `No element matches: ${selector}`);
  return result.value;
}

// Clamp a point into the viewport and report what is on top there, so callers
// can detect overlays (cookie banners, modals) that would swallow the click.
async function probePoint(tabId, x, y) {
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId },
    func: (px, py) => {
      const cx = Math.max(0, Math.min(Math.round(px), window.innerWidth - 1));
      const cy = Math.max(0, Math.min(Math.round(py), window.innerHeight - 1));
      let el = document.elementFromPoint(cx, cy);
      while (el?.shadowRoot) {
        const inner = el.shadowRoot.elementFromPoint(cx, cy);
        if (!inner || inner === el) break;
        el = inner;
      }
      return {
        x: cx,
        y: cy,
        hidden: document.visibilityState === "hidden",
        element: el ? {
          tag: el.tagName.toLowerCase(),
          id: el.id || null,
          className: typeof el.className === "string" ? el.className.slice(0, 120) : null,
          text: (el.textContent || "").trim().slice(0, 80)
        } : null
      };
    },
    args: [x, y]
  });
  return result;
}

function cdpModifierMask(m) {
  if (!m) return 0;
  // CDP bitmask: Alt=1, Ctrl=2, Meta=4, Shift=8
  return (m.alt ? 1 : 0) | (m.ctrl ? 2 : 0) | (m.meta ? 4 : 0) | (m.shift ? 8 : 0);
}

// Type into inputs, textareas AND contenteditable rich editors. Plain inputs
// use the fast in-page native-setter path; rich editors (and trusted=true) go
// through CDP Input.insertText, which produces the isTrusted keyboard input
// that editor frameworks (Lexical, Draft.js, ProseMirror, Gmail) require.
async function typeText(params, run) {
  if (!params.selector || typeof params.selector !== "string") {
    throw new Error("browser_type requires a selector.");
  }
  const tab = await resolvePageTab(params, run);
  const [{ result: focusResult }] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: pageRunner,
    args: ["focusForTyping", params, run?.expiresAt ?? null]
  });
  if (!focusResult?.ok) throw new Error(focusResult?.error || "type failed");
  const kind = focusResult.value.kind;

  if (kind === "input" && !params.trusted) {
    assertStillRunning(run);
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: pageRunner,
      args: ["type", params, run?.expiresAt ?? null]
    });
    if (!result?.ok) throw new Error(result?.error || "type failed");
    return result.value;
  }

  const target = { tabId: tab.id };
  await attachDebugger({ target });
  try {
    const text = String(params.text ?? "");
    if (text) {
      await sendInput(run, target, "Input.insertText", { text });
    }
    if (params.submit) {
      await drawBeforeInput(target, run, true);
      await pressEnterViaCdp(target, run);
    }
    return {
      typed: text.length,
      into: params.selector,
      method: "cdp",
      kind,
      submitted: Boolean(params.submit)
    };
  } finally {
    if (params.detach === true) {
      try { await chrome.debugger.detach(target); } catch {}
      attachedDebugTargets.delete(targetKey(target));
    }
  }
}

async function pressEnterViaCdp(target, run) {
  const base = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
  await sendInput(run, target, "Input.dispatchKeyEvent", {
    ...base, type: "keyDown", text: "\r", unmodifiedText: "\r"
  });
  await sendInput(run, target, "Input.dispatchKeyEvent", { ...base, type: "keyUp" });
}

const KEY_DEFS = {
  enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  tab: { key: "Tab", code: "Tab", keyCode: 9 },
  escape: { key: "Escape", code: "Escape", keyCode: 27 },
  backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  delete: { key: "Delete", code: "Delete", keyCode: 46 },
  arrowup: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  arrowright: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  home: { key: "Home", code: "Home", keyCode: 36 },
  end: { key: "End", code: "End", keyCode: 35 },
  pageup: { key: "PageUp", code: "PageUp", keyCode: 33 },
  pagedown: { key: "PageDown", code: "PageDown", keyCode: 34 },
  space: { key: " ", code: "Space", keyCode: 32, text: " " }
};

function resolveKeyDef(name) {
  const raw = String(name ?? "");
  if (!raw) throw new Error("browser_press_key requires a key.");
  const def = KEY_DEFS[raw.toLowerCase()];
  if (def) return def;
  if (raw.length === 1) {
    const upper = raw.toUpperCase();
    const code = /[a-z]/i.test(raw) ? `Key${upper}` : /[0-9]/.test(raw) ? `Digit${raw}` : "";
    return { key: raw, code, keyCode: upper.charCodeAt(0), text: raw };
  }
  throw new Error(
    `Unsupported key: ${raw}. Use a single character or one of: ${Object.keys(KEY_DEFS).join(", ")}.`
  );
}

// Trusted key press through CDP — the only way keyboard shortcuts, Enter in
// rich editors, arrow navigation and Escape reliably work on modern sites.
async function pressKey(params, run) {
  const tab = await resolveTab(params);
  if (run) run.tabId = tab.id;
  const target = { tabId: tab.id };
  const def = resolveKeyDef(params.key);
  const dialog = openDialogs.get(tab.id);
  if (dialog) return answerDialog(target, dialog, def.key);
  const modifiers = cdpModifierMask(params.modifiers);
  const repeat = Math.max(1, Math.min(20, Number(params.repeat) || 1));
  // Ctrl/Alt/Meta combos are shortcuts, not text insertion; Shift alone still types.
  const text = (modifiers & ~8) === 0 ? def.text : undefined;

  await attachDebugger({ target });
  try {
    await drawBeforeInput(target, run);
    for (let index = 0; index < repeat; index += 1) {
      await sendInput(run, target, "Input.dispatchKeyEvent", {
        type: text ? "keyDown" : "rawKeyDown",
        key: def.key,
        code: def.code,
        windowsVirtualKeyCode: def.keyCode,
        nativeVirtualKeyCode: def.keyCode,
        modifiers,
        ...(text ? { text, unmodifiedText: text } : {})
      });
      await sendInput(run, target, "Input.dispatchKeyEvent", {
        type: "keyUp",
        key: def.key,
        code: def.code,
        windowsVirtualKeyCode: def.keyCode,
        nativeVirtualKeyCode: def.keyCode,
        modifiers
      });
    }
    return { pressed: def.key, repeat, modifiers: params.modifiers || null, trusted: true };
  } finally {
    if (params.detach === true) {
      try { await chrome.debugger.detach(target); } catch {}
      attachedDebugTargets.delete(targetKey(target));
    }
  }
}

// Key events go to the page and cannot reach a pop-up box, so Enter and Escape
// are turned into its two answers.
async function answerDialog(target, dialog, key) {
  if (key !== "Enter" && key !== "Escape") {
    throw new Error(`${describeDialog(dialog)} ${DIALOG_HELP}`);
  }
  const accepted = key === "Enter";
  // Forget this box before answering: the answer can open another one at once.
  openDialogs.delete(target.tabId);
  await chrome.debugger.sendCommand(target, "Page.handleJavaScriptDialog", {
    accept: accepted,
    ...(dialog.type === "prompt" ? { promptText: dialog.defaultPrompt } : {})
  });
  return { pressed: key, dialog, accepted };
}

// Scroll: in-page by default (window, element-into-view, or inside an
// element's own scroll container); trusted=true dispatches a real mouse-wheel
// event via CDP for virtualized lists and scroll-hijacking pages.
async function scroll(params, run) {
  const tab = await resolvePageTab(params, run);

  if (params.trusted && !params.selector) {
    if (!tab.active) {
      throw new Error(
        "A trusted scroll needs the tab to be visible in its window. " +
        "Use browser_switch_tab first, or scroll without trusted."
      );
    }
    await bringTabIntoView(tab);
    const target = { tabId: tab.id };
    await attachDebugger({ target });
    try {
      const [{ result: vp }] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => ({ w: window.innerWidth, h: window.innerHeight })
      });
      const atX = typeof params.atX === "number" ? params.atX : Math.floor((vp?.w || 800) / 2);
      const atY = typeof params.atY === "number" ? params.atY : Math.floor((vp?.h || 600) / 2);
      await whileDrawn(run, tab.id, notShownError, () => sendInput(run, target, "Input.dispatchMouseEvent", {
        type: "mouseWheel",
        x: atX,
        y: atY,
        deltaX: params.x || 0,
        deltaY: params.y || 0
      }));
      // Chrome answers while the page is still gliding, so whatever ran next
      // would see it mid-scroll.
      await waitUntilStill(tab.id, { x: atX, y: atY }, run);
      return { trusted: true, wheel: { deltaX: params.x || 0, deltaY: params.y || 0, atX, atY } };
    } finally {
      if (params.detach === true) {
        try { await chrome.debugger.detach(target); } catch {}
        attachedDebugTargets.delete(targetKey(target));
      }
    }
  }

  return runInPage("scroll", params, run);
}

// Self-contained page-side runner. Cannot reference outer scope.
function pageRunner(action, params, expiresAt) {
  const ok = (value) => ({ ok: true, value });
  const err = (e) => ({ ok: false, error: String(e?.message || e) });

  // A blocked page can run this long after the command was given up on.
  if (expiresAt && Date.now() > expiresAt) {
    return err("The command was stopped before the page could run it.");
  }

  function setNativeValue(el, value) {
    const proto = el.tagName === "TEXTAREA"
      ? window.HTMLTextAreaElement.prototype
      : window.HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, "value");
    if (desc?.set) desc.set.call(el, value);
    else el.value = value;
  }

  function deepQuery(root, selector) {
    if (!root) return null;
    const direct = root.querySelector?.(selector);
    if (direct) return direct;
    const all = root.querySelectorAll?.("*") || [];
    for (const el of all) {
      if (el.shadowRoot) {
        const found = deepQuery(el.shadowRoot, selector);
        if (found) return found;
      }
    }
    return null;
  }

  function deepElementFromPoint(x, y) {
    let el = document.elementFromPoint(x, y);
    while (el?.shadowRoot) {
      const inner = el.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === el) break;
      el = inner;
    }
    return el;
  }

  function fireMouseEvent(type, el, x, y, opts) {
    const button = opts.button === "right" ? 2 : opts.button === "middle" ? 1 : 0;
    const buttonsMask =
      type === "mousedown" || type === "pointerdown" ? (button === 2 ? 2 : button === 1 ? 4 : 1) : 0;
    const init = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      detail: opts.clickCount || 1,
      clientX: x,
      clientY: y,
      screenX: x,
      screenY: y,
      button,
      buttons: buttonsMask,
      ctrlKey:  !!opts.modifiers?.ctrl,
      shiftKey: !!opts.modifiers?.shift,
      altKey:   !!opts.modifiers?.alt,
      metaKey:  !!opts.modifiers?.meta
    };
    const Ctor = type.startsWith("pointer") ? PointerEvent : MouseEvent;
    if (Ctor === PointerEvent) {
      init.pointerId = 1;
      init.pointerType = "mouse";
      init.isPrimary = true;
    }
    el.dispatchEvent(new Ctor(type, init));
  }

  function clickElementAt(el, x, y, opts) {
    el.focus?.({ preventScroll: true });
    const button = opts.button || "left";
    const clickCount = Math.max(1, Math.min(3, opts.clickCount || 1));
    const modifiers = opts.modifiers || {};
    const eventOpts = { button, clickCount, modifiers };

    fireMouseEvent("pointermove", el, x, y, eventOpts);
    fireMouseEvent("mousemove",   el, x, y, eventOpts);
    for (let i = 1; i <= clickCount; i++) {
      const o = { ...eventOpts, clickCount: i };
      fireMouseEvent("pointerdown", el, x, y, o);
      fireMouseEvent("mousedown",   el, x, y, o);
      fireMouseEvent("pointerup",   el, x, y, o);
      fireMouseEvent("mouseup",     el, x, y, o);
      if (button === "right") {
        fireMouseEvent("contextmenu", el, x, y, o);
      } else {
        fireMouseEvent("click", el, x, y, o);
        if (i === 2) fireMouseEvent("dblclick", el, x, y, o);
      }
    }
  }

  try {
    if (action === "find") {
      const target = params.selector ? deepQuery(document, params.selector) : null;
      return ok({
        found: Boolean(target),
        tag: target?.tagName?.toLowerCase() || null
      });
    }

    // A wheel or key scroll keeps gliding for a moment, which would carry the
    // target away from a click aimed now. Steps are counted, not just time,
    // because a busy page can go a long while without moving anything.
    if (action === "settle") {
      const position = () => {
        const el = typeof params.x === "number" && typeof params.y === "number"
          ? deepElementFromPoint(params.x, params.y)
          : deepQuery(document, params.selector);
        const box = el?.getBoundingClientRect();
        return box ? [box.left, box.top, box.width, box.height].join() : "";
      };
      return new Promise((resolve) => {
        const giveUpAt = Date.now() + 2000;
        let last = position();
        let stillSteps = 0;
        const tick = () => {
          const now = position();
          stillSteps = now === last ? stillSteps + 1 : 0;
          last = now;
          // Nothing moves on a hidden page, because Chrome does not draw it.
          const done = stillSteps >= 5 || document.visibilityState === "hidden";
          if (done || Date.now() > giveUpAt) return resolve(ok({ still: done }));
          setTimeout(tick, 20);
        };
        tick();
      });
    }

    // See drawBeforeInput.
    const sawDrawing = () => globalThis.yavicontrolSawDrawing ||
      performance.getEntriesByName("first-contentful-paint").length > 0;

    if (action === "neverDrawn") {
      const hidden = document.visibilityState === "hidden";
      return ok({ hidden, neverDrawn: hidden && !sawDrawing() });
    }

    if (action === "waitForDrawing") {
      if (sawDrawing()) return ok({ drawn: true });
      const isPage = window === window.top;
      return new Promise((resolve) => {
        const finish = (drawn) => {
          clearTimeout(giveUp);
          // Chrome does not draw a frame that is scrolled out of view, so ask it once.
          if (drawn || !isPage) globalThis.yavicontrolSawDrawing = true;
          resolve(ok({ drawn }));
        };
        const giveUp = setTimeout(finish, isPage ? 2500 : 700, false);
        // Chrome draws right after the animation frame, so wait one step longer.
        requestAnimationFrame(() => setTimeout(finish, 0, true));
      });
    }

    if (action === "click") {
      let target, x, y;
      if (typeof params.x === "number" && typeof params.y === "number") {
        x = params.x; y = params.y;
        target = deepElementFromPoint(x, y);
        if (!target) throw new Error(`No element at (${x}, ${y})`);
      } else if (params.selector) {
        target = deepQuery(document, params.selector);
        if (!target) throw new Error(`No element matches: ${params.selector}`);
        target.scrollIntoView({ behavior: "instant", block: "center", inline: "center" });
        const r = target.getBoundingClientRect();
        x = r.left + r.width / 2;
        y = r.top + r.height / 2;
      } else {
        throw new Error("click requires selector or x+y");
      }
      clickElementAt(target, x, y, params);
      return ok({
        clicked: params.selector || `(${Math.round(x)}, ${Math.round(y)})`,
        button: params.button || "left",
        clickCount: params.clickCount || 1,
        tag: target.tagName?.toLowerCase()
      });
    }

    if (action === "focusForTyping") {
      const el = deepQuery(document, params.selector);
      if (!el) throw new Error(`No element matches: ${params.selector}`);
      el.scrollIntoView({ behavior: "instant", block: "center" });
      el.focus?.();
      const tag = el.tagName || "";
      if (tag === "INPUT" || tag === "TEXTAREA") {
        if (params.trusted && params.clear !== false) {
          setNativeValue(el, "");
          el.dispatchEvent(new Event("input", { bubbles: true }));
        }
        return ok({ kind: "input" });
      }
      if (el.isContentEditable) {
        // Select all (replace) or collapse the caret to the end (append);
        // the CDP insertText that follows replaces the current selection.
        const selection = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(el);
        if (params.clear === false) range.collapse(false);
        selection.removeAllRanges();
        selection.addRange(range);
        return ok({ kind: "editable" });
      }
      throw new Error(
        `Element is not typeable (tag ${tag.toLowerCase() || "unknown"}); ` +
        "use an input, textarea, or contenteditable selector."
      );
    }

    if (action === "type") {
      const el = deepQuery(document, params.selector);
      if (!el) throw new Error(`No element matches: ${params.selector}`);
      el.focus();
      setNativeValue(el, params.clear === false ? String(el.value ?? "") + params.text : params.text);
      el.dispatchEvent(new Event("input",  { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      if (params.submit) {
        const form = el.closest("form");
        if (form) {
          form.requestSubmit ? form.requestSubmit() : form.submit();
        } else {
          el.dispatchEvent(new KeyboardEvent("keydown", {
            key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true
          }));
          el.dispatchEvent(new KeyboardEvent("keyup", {
            key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true
          }));
        }
      }
      return ok({ typed: (params.text || "").length, into: params.selector });
    }

    if (action === "scroll") {
      if (params.selector) {
        const el = deepQuery(document, params.selector);
        if (!el) throw new Error(`No element matches: ${params.selector}`);
        if (params.x || params.y) {
          // Scroll INSIDE the element's own scroll container.
          el.scrollBy({ left: params.x || 0, top: params.y || 0, behavior: "instant" });
          return ok({
            scrolled: params.selector,
            scrollLeft: el.scrollLeft,
            scrollTop: el.scrollTop
          });
        }
        el.scrollIntoView({ behavior: "instant", block: "center" });
        return ok({ scrolledTo: params.selector });
      }
      window.scrollBy({ left: params.x || 0, top: params.y || 0, behavior: "instant" });
      return ok({ x: window.scrollX, y: window.scrollY });
    }

    if (action === "waitFor") {
      const timeoutMs = params.timeoutMs || 10000;
      return new Promise((resolve) => {
        const start = Date.now();
        const tick = () => {
          if (deepQuery(document, params.selector)) {
            return resolve(ok({ found: params.selector }));
          }
          if (Date.now() - start > timeoutMs) {
            return resolve(err(new Error(`waitFor timed out: ${params.selector}`)));
          }
          setTimeout(tick, 100);
        };
        tick();
      });
    }

    throw new Error(`unknown action: ${action}`);
  } catch (e) {
    return err(e);
  }
}

async function listTabs() {
  const tabs = await chrome.tabs.query({});
  return tabs.map((t) => ({
    id: t.id, url: t.url, title: t.title, active: t.active, windowId: t.windowId
  }));
}

async function switchTab(tabId) {
  const tab = await chrome.tabs.get(requireNumber(tabId, "tabId"));
  await chrome.windows.update(tab.windowId, { focused: true });
  await chrome.tabs.update(tabId, { active: true });
  return { id: tab.id, url: tab.url, title: tab.title };
}

async function goBack(params, run) {
  return stepThroughHistory(await resolvePageTab(params, run), -1, run);
}

async function goForward(params, run) {
  return stepThroughHistory(await resolvePageTab(params, run), 1, run);
}

// chrome.tabs.goBack does what Chrome's Back button does: it skips every page that
// nobody has clicked on. After pages were opened by address it went back too far or
// found nothing. The page's own history goes exactly one step.
async function stepThroughHistory(tab, step, run) {
  // Chrome reports the new page only when it arrives, which a slow server can hold
  // up for long. So setting off for it counts as well.
  let started = false;
  const onUpdated = (id, info) => {
    if (id === tab.id && (info.status === "loading" || info.url)) started = true;
  };
  const onSetOff = ({ tabId, frameId }) => {
    if (tabId === tab.id && frameId === 0) started = true;
  };
  chrome.tabs.onUpdated.addListener(onUpdated);
  chrome.webNavigation.onBeforeNavigate.addListener(onSetOff);
  try {
    const stepped = await Promise.race([
      chrome.scripting.executeScript({
        target: { tabId: tab.id },
        injectImmediately: true,
        // A page that wakes up late must not step as well.
        func: (by, before) => Date.now() < before && (history.go(by), true),
        args: [step, Date.now() + 1500]
      }).then(([{ result }]) => result, () => false),
      new Promise((resolve) => setTimeout(resolve, 2000, false))
    ]);
    if (!stepped && !started) {
      assertStillRunning(run);
      await stepFromOutside({ tabId: tab.id }, step);
    }
    const giveUpAt = Date.now() + 2000;
    while (!started) {
      if (Date.now() > giveUpAt) throw noPageError(step);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  } finally {
    chrome.tabs.onUpdated.removeListener(onUpdated);
    chrome.webNavigation.onBeforeNavigate.removeListener(onSetOff);
  }
  await waitForTabComplete(tab.id);
  const updated = await chrome.tabs.get(tab.id);
  return { url: updated.url, title: updated.title };
}

// An error page and a page that hangs run no scripts, but the debugger can still go
// exactly one step. Chrome's own pages refuse that too, so there it is the button.
async function stepFromOutside(target, step) {
  try {
    await attachDebugger({ target });
  } catch {
    return step < 0 ? chrome.tabs.goBack(target.tabId) : chrome.tabs.goForward(target.tabId);
  }
  const { entries, currentIndex } =
    await chrome.debugger.sendCommand(target, "Page.getNavigationHistory");
  const entry = entries[currentIndex + step];
  if (!entry) throw noPageError(step);
  await chrome.debugger.sendCommand(target, "Page.navigateToHistoryEntry", { entryId: entry.id });
}

function noPageError(step) {
  const way = step < 0 ? "back" : "forward";
  return new Error(`The tab did not go ${way}. It probably has no page to go ${way} to.`);
}

// --- Low-level Chrome / CDP handlers ------------------------------------

async function executeScript(params) {
  const tabId = params.tabId === "active" || params.tabId === undefined
    ? await getActiveTabId()
    : requireNumber(params.tabId, "tabId");

  if (typeof params.functionBody !== "string" && typeof params.code !== "string") {
    throw new Error("scripting.execute requires functionBody or code.");
  }

  const source = params.functionBody || params.code;
  const args = Array.isArray(params.args) ? params.args : [];
  const expression = typeof params.functionBody === "string"
    ? `(async () => { const args = ${JSON.stringify(args)}; ${source}\n})()`
    : source;

  return sendDebuggerCommand({
    target: { tabId },
    method: "Runtime.evaluate",
    params: {
      expression,
      awaitPromise: params.awaitPromise !== false,
      returnByValue: params.returnByValue !== false,
      userGesture: params.userGesture !== false
    },
    detach: Boolean(params.detach)
  });
}

async function targetFromParams(params) {
  if (params.target) {
    return params.target;
  }
  const tabId = params.tabId === "active" || params.tabId === undefined
    ? await getActiveTabId()
    : requireNumber(params.tabId, "tabId");
  return { tabId };
}

function targetKey(target) {
  return JSON.stringify(target);
}

async function attachDebugger(params) {
  const target = await targetFromParams(params);
  const key = targetKey(target);
  if (attachedDebugTargets.has(key)) {
    return { attached: true, target, alreadyAttached: true };
  }

  await chrome.debugger.attach(target, params.version || "1.3");
  attachedDebugTargets.add(key);
  if (typeof target.tabId === "number") {
    // Page events announce pop-up boxes. Not awaited, because a page that is
    // already blocked would never answer.
    chrome.debugger.sendCommand(target, "Page.enable").catch(() => {});
  }
  return { attached: true, target };
}

function assertStillRunning(run) {
  if (run?.ended) throw new Error("The command was already stopped.");
}

// Input for multi-step actions. A step that was stuck can wake up long after
// its command was given up on, and must not go on to click or type.
async function sendInput(run, target, method, params) {
  assertStillRunning(run);
  return chrome.debugger.sendCommand(target, method, params);
}

// Chrome throws real clicks and keys away until it has drawn the page once, and
// still answers that they were handled. A page opened out of sight is never drawn
// by itself, so ask for one drawing before the first real input. Focus emulation
// does that without bringing the tab or the window forward. A frame from another
// site is drawn on its own, so the frames are asked too, but only for a moment: one
// that hangs, an ad for example, must not hold the input up.
// A click needs the page for its other steps as well, so it waits for the page's
// answer (patient). A key or a raw press does not: a page that is busy or stopped
// by a pop-up box must not hold those up, so they go ahead as they always did.
// Returns whether the page is hidden.
async function drawBeforeInput(target, run, patient = false) {
  // Nothing reaches a page behind a pop-up box, and it cannot answer either.
  if (typeof target.tabId !== "number" || openDialogs.has(target.tabId)) return false;
  const within = (ms, answer) => {
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(resolve, ms, null); });
    return Promise.race([answer, late]).finally(() => clearTimeout(timer));
  };
  const ask = async (action, where) => {
    const answers = await chrome.scripting.executeScript({
      target: { tabId: target.tabId, ...where },
      injectImmediately: true, // A page that is still loading must not hold it up either.
      func: pageRunner,
      args: [action, {}, run?.expiresAt ?? null]
    }).catch(() => []); // chrome:// pages refuse scripts.
    return answers.map(({ result }) => result?.value ?? {});
  };
  const askPage = async (action) => (await ask(action))[0] ?? {};
  const askFrames = async (action, ms) => (await within(ms, ask(action, { allFrames: true }))) ?? [];
  const emulateFocus = (enabled) =>
    chrome.debugger.sendCommand(target, "Emulation.setFocusEmulationEnabled", { enabled });

  const page = patient
    ? await askPage("neverDrawn")
    : (await within(PAGE_ANSWER_MS, askPage("neverDrawn"))) ?? {};
  if (!page.hidden) return false;
  if (!page.neverDrawn && !(await askFrames("neverDrawn", 500)).some((frame) => frame.neverDrawn)) {
    return true;
  }

  assertStillRunning(run);
  await emulateFocus(true);
  let drawn = false;
  try {
    // The page gives up by itself after 2.5 s, but its clock runs slow while hidden.
    ({ drawn } = (await within(4000, askPage("waitForDrawing"))) ?? {});
    if (drawn) await askFrames("waitForDrawing", 1000);
  } finally {
    await emulateFocus(false).catch(() => {});
  }
  if (!drawn) {
    throw new Error(
      "Chrome has not drawn this page yet, so it would throw the input away. " +
      "Show the Chrome window, then try again."
    );
  }
  return true;
}

async function detachDebugger(params) {
  const target = await targetFromParams(params);
  await chrome.debugger.detach(target);
  attachedDebugTargets.delete(targetKey(target));
  return { detached: true, target };
}

// debugger.command as a client sends it. The tab is noted, so that stopping the
// command detaches the debugger there, which is what makes Chrome drop the call.
async function sendRawDebuggerCommand(params, run) {
  const target = await targetFromParams(params);
  const send = () => sendDebuggerCommand({ ...params, target });
  if (typeof target.tabId !== "number") return send();
  if (run) run.tabId = target.tabId;
  const method = params.method || params.command;
  if (startsInput(method, params)) {
    await attachDebugger({ target, version: params.version });
    await drawBeforeInput(target, run);
  }
  if (!waitsForDrawing("debugger.command", params)) return send();
  return whileDrawn(run, target.tabId, (reason) => notDrawnError(method, reason, true), send);
}

async function sendDebuggerCommand(params) {
  const target = await targetFromParams(params);
  const method = params.method || params.command;
  if (!method || typeof method !== "string") {
    throw new Error("debugger.command requires method.");
  }

  await attachDebugger({ target, version: params.version });
  const shouldDetach = Boolean(params.detach);
  try {
    const result = await chrome.debugger.sendCommand(
      target,
      method,
      params.commandParams || params.params || {}
    );
    if (result?.exceptionDetails) {
      const message = result.exceptionDetails.exception?.description ||
        result.exceptionDetails.text ||
        "JavaScript evaluation failed.";
      throw new Error(message);
    }
    return result;
  } finally {
    if (shouldDetach) {
      try {
        await chrome.debugger.detach(target);
      } catch {
        // The tab or debugger session may already have closed.
      }
      attachedDebugTargets.delete(targetKey(target));
    }
  }
}

async function evaluateWithDebugger(params) {
  const tabId = params.tabId === "active" || params.tabId === undefined
    ? await getActiveTabId()
    : requireNumber(params.tabId, "tabId");
  const expression = params.expression || params.code;
  if (!expression || typeof expression !== "string") {
    throw new Error("debugger.eval requires expression or code.");
  }

  return sendDebuggerCommand({
    target: { tabId },
    method: "Runtime.evaluate",
    params: {
      expression,
      awaitPromise: params.awaitPromise !== false,
      returnByValue: params.returnByValue !== false,
      userGesture: params.userGesture !== false
    },
    detach: params.detach !== false
  });
}

async function clickWithDebugger(params, run) {
  const tabId = params.tabId === "active" || params.tabId === undefined
    ? await getActiveTabId()
    : requireNumber(params.tabId, "tabId");
  const target = { tabId };
  const x = requireNumber(params.x, "x");
  const y = requireNumber(params.y, "y");
  const button = params.button || "left";
  const clickCount = params.clickCount || 1;

  await attachDebugger({ target });
  try {
    const hidden = await drawBeforeInput(target, run);
    // On a hidden page Chrome holds the hover step back for 5 seconds.
    if (!hidden) {
      await sendDebuggerCommand({
        target,
        method: "Input.dispatchMouseEvent",
        params: { type: "mouseMoved", x, y, button: "none" }
      });
    }
    await sendDebuggerCommand({
      target,
      method: "Input.dispatchMouseEvent",
      params: { type: "mousePressed", x, y, button, clickCount }
    });
    await sendDebuggerCommand({
      target,
      method: "Input.dispatchMouseEvent",
      params: { type: "mouseReleased", x, y, button, clickCount }
    });
  } finally {
    // Stay attached by default: repeated attach/detach makes the debugger
    // infobar flicker and shift click geometry between commands.
    if (params.detach === true) {
      try {
        await chrome.debugger.detach(target);
      } catch {
        // The tab or debugger session may already have closed.
      }
      attachedDebugTargets.delete(targetKey(target));
    }
  }

  return { clicked: true, tabId, x, y, button, clickCount };
}

async function typeWithDebugger(params) {
  const tabId = params.tabId === "active" || params.tabId === undefined
    ? await getActiveTabId()
    : requireNumber(params.tabId, "tabId");
  const text = String(params.text ?? "");
  if (!text) {
    return { typed: true, tabId, textLength: 0 };
  }

  await sendDebuggerCommand({
    target: { tabId },
    method: "Input.insertText",
    params: { text },
    detach: params.detach === true
  });

  return { typed: true, tabId, textLength: text.length };
}

async function setAutomationStorage(items) {
  const values = items && typeof items === "object" ? items : {};
  assertStorageKeysAreSafe(Object.keys(values));
  await chrome.storage.local.set(values);
  return { stored: Object.keys(values) };
}

async function removeAutomationStorage(keys) {
  const list = Array.isArray(keys) ? keys : [keys];
  assertStorageKeysAreSafe(list);
  await chrome.storage.local.remove(keys);
  return { removed: list };
}

async function clearAutomationStorage() {
  const settings = await getSettings();
  await chrome.storage.local.clear();
  await chrome.storage.local.set(settings);
  return { cleared: true, preserved: [...INTERNAL_STORAGE_KEYS] };
}

function assertStorageKeysAreSafe(keys) {
  const protectedKey = keys.find((key) => INTERNAL_STORAGE_KEYS.has(String(key)));
  if (protectedKey) {
    throw new Error(
      `Storage key "${protectedKey}" is managed by YaviControl. Change it through the extension popup.`
    );
  }
}

async function callChromeApi(params, run) {
  if (!params.path || typeof params.path !== "string") {
    throw new Error("chrome.call requires path, for example tabs.query.");
  }

  if ([
    "storage.local.set",
    "storage.local.remove",
    "storage.local.clear",
    "runtime.reload"
  ].includes(params.path)) {
    throw new Error(
      `chrome.call cannot invoke ${params.path}; use the safe dedicated command or the extension popup.`
    );
  }

  const parts = params.path.split(".").filter(Boolean);
  let receiver = chrome;
  for (let index = 0; index < parts.length - 1; index += 1) {
    receiver = receiver?.[parts[index]];
  }
  const methodName = parts[parts.length - 1];
  const method = receiver?.[methodName];
  if (typeof method !== "function") {
    throw new Error(`Chrome API path is not callable: ${params.path}`);
  }

  const args = Array.isArray(params.args) ? params.args : [];
  const call = () => method.apply(receiver, args);
  // The same Chrome call as the tabs.captureVisibleTab command, by its path.
  return waitsForDrawing("chrome.call", params) ? whileWindowDrawn(run, args[0], call) : call();
}

function serializeError(error) {
  return {
    name: error?.name || "Error",
    message: error?.message || String(error),
    stack: error?.stack
  };
}

setActionState("offline");
