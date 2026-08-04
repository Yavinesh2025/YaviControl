const START_COMMAND = "node bridge/server.js";
const POLL_INTERVAL_MS = 2000;

const ui = {
  app: document.querySelector("#app"),
  state: document.querySelector("#state"),
  stateLabel: document.querySelector("#stateLabel"),
  connectionTitle: document.querySelector("#connectionTitle"),
  details: document.querySelector("#details"),
  form: document.querySelector("#settingsForm"),
  fieldset: document.querySelector("#settingsFieldset"),
  bridgeUrl: document.querySelector("#bridgeUrl"),
  bridgeUrlError: document.querySelector("#bridgeUrlError"),
  autoReconnect: document.querySelector("#autoReconnect"),
  save: document.querySelector("#save"),
  reset: document.querySelector("#reset"),
  reconnect: document.querySelector("#reconnect"),
  feedback: document.querySelector("#feedback"),
  copyCommand: document.querySelector("#copyCommand"),
  version: document.querySelector("#version")
};

let savedSettings = null;
let hydrated = false;
let dirty = false;
let busyAction = null;
let statusRequest = null;
let pollTimer = null;
let feedbackTimer = null;

ui.form.addEventListener("submit", saveSettings);
ui.bridgeUrl.addEventListener("input", handleSettingsEdit);
ui.bridgeUrl.addEventListener("blur", () => validateBridgeUrl({ showError: true }));
ui.autoReconnect.addEventListener("change", handleSettingsEdit);
ui.reset.addEventListener("click", discardChanges);
ui.reconnect.addEventListener("click", reconnect);
ui.copyCommand.addEventListener("click", copyStartCommand);

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    clearTimeout(pollTimer);
    pollTimer = null;
    void pollStatus();
  }
});

window.addEventListener("unload", () => {
  clearTimeout(pollTimer);
  clearTimeout(feedbackTimer);
});

ui.version.textContent = chrome.runtime.getManifest().version;
void initialize();

async function initialize() {
  setBusy("load");
  renderConnection({
    state: "checking",
    label: "Checking",
    title: "Checking connection…",
    details: "Reading the saved connection settings."
  });

  try {
    await refreshStatus({ hydrate: true });
  } catch (error) {
    renderUnavailable(error);
    showFeedback(error.message, "error", 0);
  } finally {
    setBusy(null);
    ui.app.setAttribute("aria-busy", "false");
    schedulePoll();
  }
}

async function saveSettings(event) {
  event.preventDefault();
  if (!hydrated || busyAction) return;

  const validation = validateBridgeUrl({ showError: true });
  if (!validation.ok) {
    ui.bridgeUrl.focus();
    return;
  }

  setBusy("save");
  try {
    const response = await sendRuntimeMessage({
      type: "settings",
      bridgeUrl: validation.value,
      autoReconnect: ui.autoReconnect.checked
    });
    assertOk(response);

    savedSettings = {
      bridgeUrl: response.settings?.bridgeUrl || validation.value,
      autoReconnect: Boolean(response.settings?.autoReconnect)
    };
    ui.bridgeUrl.value = savedSettings.bridgeUrl;
    ui.autoReconnect.checked = savedSettings.autoReconnect;
    dirty = false;
    clearFieldError();
    showFeedback("Settings saved.", "success");
    await refreshStatus();
  } catch (error) {
    showFeedback(error.message, "error", 0);
  } finally {
    setBusy(null);
  }
}

async function reconnect() {
  if (!hydrated || dirty || busyAction) return;

  setBusy("reconnect");
  renderConnection({
    state: "connecting",
    label: "Connecting",
    title: "Connecting to bridge…",
    details: "Opening a fresh connection using the saved URL."
  });

  try {
    const response = await sendRuntimeMessage({ type: "reconnect" });
    assertOk(response);
    if (response.status) renderStatus(response.status);
    showFeedback("Reconnect requested.", "success");
    setTimeout(() => void refreshStatus().catch(renderUnavailable), 350);
  } catch (error) {
    renderUnavailable(error);
    showFeedback(error.message, "error", 0);
  } finally {
    setBusy(null);
  }
}

function discardChanges() {
  if (!savedSettings || busyAction) return;
  ui.bridgeUrl.value = savedSettings.bridgeUrl;
  ui.autoReconnect.checked = savedSettings.autoReconnect;
  dirty = false;
  clearFieldError();
  showFeedback("Unsaved changes discarded.", "neutral");
  updateControls();
}

function handleSettingsEdit() {
  const errorIsVisible = ui.bridgeUrl.getAttribute("aria-invalid") === "true";
  validateBridgeUrl({ showError: errorIsVisible });
  updateDirtyState();
}

function updateDirtyState() {
  dirty = Boolean(savedSettings) && (
    ui.bridgeUrl.value.trim() !== savedSettings.bridgeUrl ||
    ui.autoReconnect.checked !== savedSettings.autoReconnect
  );
  updateControls();
}

function hydrateSettings(status) {
  savedSettings = {
    bridgeUrl: status.bridgeUrl,
    autoReconnect: Boolean(status.autoReconnect)
  };
  ui.bridgeUrl.value = savedSettings.bridgeUrl;
  ui.autoReconnect.checked = savedSettings.autoReconnect;
  hydrated = true;
  dirty = false;
  clearFieldError();
  updateControls();
}

async function refreshStatus({ hydrate = false } = {}) {
  if (statusRequest) return statusRequest;

  statusRequest = (async () => {
    const response = await sendRuntimeMessage({ type: "status" });
    assertOk(response);
    const status = response.status;
    if (!status || typeof status !== "object") {
      throw new Error("The extension returned an invalid status response.");
    }

    const settingsChanged = savedSettings && (
      status.bridgeUrl !== savedSettings.bridgeUrl ||
      Boolean(status.autoReconnect) !== savedSettings.autoReconnect
    );
    if (!hydrated || hydrate || (!dirty && settingsChanged)) {
      hydrateSettings(status);
    }
    renderStatus(status);
    return status;
  })();

  try {
    return await statusRequest;
  } finally {
    statusRequest = null;
  }
}

async function pollStatus() {
  if (document.visibilityState === "hidden") {
    schedulePoll();
    return;
  }

  try {
    await refreshStatus();
  } catch (error) {
    renderUnavailable(error);
  } finally {
    schedulePoll();
  }
}

function schedulePoll() {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(pollStatus, POLL_INTERVAL_MS);
}

function renderStatus(status) {
  if (status.connected) {
    const when = formatRelativeTime(status.lastConnectedAt);
    renderConnection({
      state: "connected",
      label: "Connected",
      title: "Bridge connected",
      details: when
        ? `Connected ${when}. Chrome is ready for local control.`
        : "Chrome is ready for local control."
    });
    return;
  }

  if (status.connecting) {
    renderConnection({
      state: "connecting",
      label: "Connecting",
      title: "Connecting to bridge…",
      details: "Trying the saved localhost address."
    });
    return;
  }

  if (!status.autoReconnect) {
    renderConnection({
      state: "paused",
      label: "Paused",
      title: "Auto reconnect is paused",
      details: "Use Reconnect whenever you want to open a one-time connection."
    });
    return;
  }

  const usefulError = status.lastError && status.lastError !== "WebSocket connection failed."
    ? status.lastError
    : `Start the local bridge with “${START_COMMAND}”, then reconnect.`;
  renderConnection({
    state: "offline",
    label: "Offline",
    title: "Bridge offline",
    details: usefulError
  });
}

function renderUnavailable(error) {
  renderConnection({
    state: "unavailable",
    label: "Unavailable",
    title: "Status unavailable",
    details: error?.message || "The extension service worker did not respond."
  });
}

function renderConnection({ state, label, title, details }) {
  ui.state.dataset.state = state;
  ui.reconnect.classList.toggle("button--primary", state !== "connected");
  ui.reconnect.classList.toggle("button--secondary", state === "connected");
  setText(ui.stateLabel, label);
  setText(ui.connectionTitle, title);
  setText(ui.details, details);
}

function validateBridgeUrl({ showError = false } = {}) {
  const raw = ui.bridgeUrl.value.trim();
  let parsed;
  let message = "";

  ui.bridgeUrl.setCustomValidity("");
  if (!raw) {
    message = "Enter a bridge URL.";
  } else {
    try {
      parsed = new URL(raw);
    } catch {
      message = "Enter a valid URL, such as ws://127.0.0.1:32177/ws.";
    }
  }

  if (!message && parsed.protocol !== "ws:") {
    message = "The bridge URL must start with ws://.";
  }
  if (!message && !["127.0.0.1", "localhost"].includes(parsed.hostname.toLowerCase())) {
    message = "Use 127.0.0.1 or localhost. Remote addresses are blocked.";
  }
  if (!message && (parsed.username || parsed.password)) {
    message = "Remove the username and password from this URL.";
  }
  if (!message && (parsed.pathname !== "/ws" || parsed.search || parsed.hash)) {
    message = "The bridge URL must end with /ws and have no query or fragment.";
  }

  if (message) {
    ui.bridgeUrl.setCustomValidity(message);
    if (showError) showFieldError(message);
    return { ok: false, message };
  }

  clearFieldError();
  return { ok: true, value: parsed.toString() };
}

function showFieldError(message) {
  ui.bridgeUrl.setAttribute("aria-invalid", "true");
  ui.bridgeUrlError.textContent = message;
  ui.bridgeUrlError.hidden = false;
}

function clearFieldError() {
  ui.bridgeUrl.setCustomValidity("");
  ui.bridgeUrl.removeAttribute("aria-invalid");
  ui.bridgeUrlError.textContent = "";
  ui.bridgeUrlError.hidden = true;
}

function setBusy(action) {
  busyAction = action;
  ui.app.setAttribute("aria-busy", action ? "true" : "false");
  ui.save.textContent = action === "save" ? "Saving…" : "Save changes";
  ui.reconnect.textContent = action === "reconnect" ? "Connecting…" : "Reconnect";
  updateControls();
}

function updateControls() {
  const unavailable = !hydrated || Boolean(busyAction);
  ui.fieldset.disabled = unavailable;
  ui.save.disabled = unavailable || !dirty || !ui.bridgeUrl.validity.valid;
  ui.reset.disabled = unavailable || !dirty;
  ui.reconnect.disabled = unavailable || dirty;
  ui.reconnect.title = dirty ? "Save or discard your changes before reconnecting." : "";
}

function showFeedback(message, tone = "neutral", timeoutMs = 5000) {
  clearTimeout(feedbackTimer);
  ui.feedback.setAttribute("role", tone === "error" ? "alert" : "status");
  ui.feedback.dataset.tone = tone;
  setText(ui.feedback, message);

  if (timeoutMs > 0) {
    feedbackTimer = setTimeout(() => {
      ui.feedback.setAttribute("role", "status");
      ui.feedback.removeAttribute("data-tone");
      setText(ui.feedback, "");
    }, timeoutMs);
  }
}

async function copyStartCommand() {
  try {
    await navigator.clipboard.writeText(START_COMMAND);
    showFeedback("Bridge start command copied.", "success");
  } catch {
    showFeedback(`Copy failed. Use: ${START_COMMAND}`, "error", 0);
  }
}

async function sendRuntimeMessage(message) {
  try {
    const response = await chrome.runtime.sendMessage(message);
    if (!response) {
      throw new Error("The extension did not return a response.");
    }
    return response;
  } catch (error) {
    const messageText = String(error?.message || error || "");
    if (messageText.includes("context invalidated")) {
      throw new Error("YaviControl was updated. Close and reopen this popup.");
    }
    throw new Error(messageText || "The extension service worker did not respond.");
  }
}

function assertOk(response) {
  if (response?.ok) return;
  throw new Error(response?.error?.message || "The request failed.");
}

function formatRelativeTime(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";

  const elapsedSeconds = Math.max(0, Math.round((Date.now() - date.getTime()) / 1000));
  if (elapsedSeconds < 15) return "just now";
  if (elapsedSeconds < 90) return "about a minute ago";
  if (elapsedSeconds < 3600) return `${Math.round(elapsedSeconds / 60)} minutes ago`;

  return `at ${new Intl.DateTimeFormat([], {
    hour: "numeric",
    minute: "2-digit"
  }).format(date)}`;
}

function setText(element, value) {
  const next = String(value ?? "");
  if (element.textContent !== next) {
    element.textContent = next;
  }
}
