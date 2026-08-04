#!/usr/bin/env node
// YaviControl CLI — the Codex / terminal front-end.
// Talks to the local bridge over HTTP. Any bridge command can be invoked with
// `command <name> <json>`; the shortcuts below cover the common cases.

const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const DEFAULT_PORT = Number(process.env.YAVICONTROL_PORT || 32177);
const HOST = process.env.YAVICONTROL_HOST || "127.0.0.1";
const SESSION_ID = process.env.YAVICONTROL_SESSION_ID || "";

const [command, ...args] = process.argv.slice(2);

main().catch((error) => {
  console.error(formatCliError(error));
  process.exitCode = 1;
});

async function main() {
  switch (command) {
    case "health":
    case undefined:
      return printJson(await request("GET", "/health"));

    case "commands":
      return printJson(await request("GET", "/commands"));

    case "doctor":
    case "ready":
      return doctor();

    case "help":
    case "--help":
    case "-h":
      return printUsage();

    case "cmd":
    case "command":
      return runCommand(args);

    case "open":
      return openUrl(args);

    case "nav":
      return navigate(args);

    case "eval":
      return evalInTab(args);

    case "cdp":
      return cdp(args);

    case "screenshot":
      return screenshot(args);

    default:
      printUsage();
      process.exitCode = 1;
  }
}

async function doctor() {
  let health;
  try {
    health = await request("GET", "/health");
  } catch (error) {
    console.log("YaviControl doctor");
    console.log(`[ACTION] Local bridge is not reachable at http://${HOST}:${DEFAULT_PORT}.`);
    console.log("         Start it with: node bridge/server.js");
    process.exitCode = 1;
    return;
  }

  console.log("YaviControl doctor");
  if (health.bridge?.name !== "YaviControl") {
    console.log(`[ACTION] Port ${DEFAULT_PORT} is occupied by a different service.`);
    console.log("         Choose another YAVICONTROL_PORT or stop the conflicting service.");
    process.exitCode = 1;
    return;
  }
  console.log(`[OK] Local bridge is running at http://${HOST}:${DEFAULT_PORT}.`);
  const sessions = health.extension?.sessions || [];
  if (SESSION_ID && !sessions.some((session) => session.sessionId === SESSION_ID)) {
    console.log(`[ACTION] Session "${SESSION_ID}" is not connected.`);
    console.log("         Run without YAVICONTROL_SESSION_ID to list active sessions.");
    process.exitCode = 1;
    return;
  }
  if (health.extension?.connectionCount > 1 && !SESSION_ID) {
    console.log(`[ACTION] ${health.extension.connectionCount} Chrome sessions are connected.`);
    for (const session of sessions) {
      console.log(`         ${session.sessionId}  extension ${session.extensionId}`);
    }
    console.log("         Set YAVICONTROL_SESSION_ID to choose one session.");
    process.exitCode = 1;
    return;
  }
  if (health.extension?.connected) {
    const version = health.extension.lastHello?.version;
    console.log(`[OK] Chrome extension is connected${version ? ` (version ${version})` : ""}.`);
    console.log("[READY] Browser control is available.");
    return;
  }

  console.log("[ACTION] Chrome extension is not connected.");
  console.log("         Start the managed Chrome profile with: node tools/launch-chrome.js");
  process.exitCode = 1;
}

async function runCommand(argv) {
  const name = argv[0];
  if (!name) {
    throw new Error("Missing command name.");
  }
  const params = argv[1] ? parseJson(argv[1]) : {};
  return printJson(await postChecked(name, params));
}

async function openUrl(argv) {
  const url = argv[0];
  if (!url) {
    throw new Error("Missing URL.");
  }
  return printJson(await postChecked("tabs.create", { url }));
}

async function navigate(argv) {
  const url = argv[0];
  if (!url) {
    throw new Error("Missing URL.");
  }
  return printJson(await postChecked("browser_navigate", { url }));
}

async function evalInTab(argv) {
  const tabArg = argv[0];
  const expression = argv.slice(1).join(" ");
  if (!tabArg || !expression) {
    throw new Error("Usage: node tools/yavi.js eval <active|tabId> <expression>");
  }

  const tabId = parseTabId(tabArg);
  return printJson(await postChecked("debugger.eval", { tabId, expression }));
}

async function cdp(argv) {
  const tabId = parseTabId(argv[0]);
  const method = argv[1];
  const params = argv[2] ? parseJson(argv[2]) : {};
  if (!method || (tabId !== "active" && !Number.isFinite(tabId))) {
    throw new Error("Usage: node tools/yavi.js cdp <active|tabId> <Method.name> [jsonParams]");
  }

  return printJson(await postChecked("debugger.command", {
    tabId,
    method,
    params
  }));
}

async function screenshot(argv) {
  const tabArg = argv[0] || "active";
  const outputPath = argv[1] || path.resolve(process.cwd(), "yavicontrol-screenshot.png");
  const tabId = parseTabId(tabArg);
  let windowId;

  if (tabId !== "active") {
    const tabResponse = await postChecked("chrome.call", { path: "tabs.get", args: [tabId] });
    windowId = tabResponse.result?.windowId;
    if (typeof windowId === "number") {
      await postChecked("windows.update", { windowId, updateInfo: { focused: true } });
    }
    await postChecked("tabs.update", { tabId, properties: { active: true } });
  }

  // Preferred path: browser_screenshot auto-scales the PNG so 1 image px =
  // 1 CSS px and reports the viewport alongside the image.
  const response = await postChecked("browser_screenshot", {});
  const dataUrl = response.result?.dataUrl;

  if (typeof dataUrl === "string") {
    const base64 = dataUrl.replace(/^data:image\/png;base64,/, "");
    fs.writeFileSync(outputPath, Buffer.from(base64, "base64"));
    console.log(JSON.stringify({ path: outputPath, viewport: response.result.viewport || null }, null, 2));
    return;
  }

  // Fallback: raw capture of the visible tab (no DPI normalization).
  const captured = await postChecked("tabs.captureVisibleTab", {
    windowId,
    options: { format: "png" }
  });

  if (typeof captured.result !== "string") {
    throw new Error("The extension did not return PNG screenshot data.");
  }

  const base64 = captured.result.replace(/^data:image\/png;base64,/, "");
  fs.writeFileSync(outputPath, Buffer.from(base64, "base64"));
  console.log(outputPath);
}

function postCommand(name, params) {
  return request("POST", "/command", {
    command: name,
    params,
    ...(SESSION_ID ? { sessionId: SESSION_ID } : {})
  });
}

async function postChecked(name, params) {
  const response = await postCommand(name, params);
  if (response?.ok === false) {
    const error = new Error(response.error?.message || `Command failed: ${name}`);
    error.response = response;
    throw error;
  }
  return response;
}

function parseTabId(value) {
  if (value === "active") return "active";
  const tabId = Number(value);
  if (!Number.isInteger(tabId) || tabId < 0) {
    throw new Error("Tab ID must be a non-negative integer or 'active'.");
  }
  return tabId;
}

function request(method, pathname, body) {
  const data = body ? JSON.stringify(body) : "";

  return new Promise((resolve, reject) => {
    const requestOptions = {
      host: HOST,
      port: DEFAULT_PORT,
      path: pathname,
      method,
      headers: data
        ? {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(data)
          }
        : undefined
    };

    const req = http.request(requestOptions, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        try {
          const payload = raw ? JSON.parse(raw) : {};
          if (res.statusCode >= 400) {
            const error = new Error(payload.error?.message || `HTTP ${res.statusCode}`);
            error.response = payload;
            reject(error);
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

function parseJson(raw) {
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new Error(`Invalid JSON: ${error.message}`);
  }
}

function printJson(value) {
  console.log(JSON.stringify(value, null, 2));
}

function formatCliError(error) {
  if (["ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH"].includes(error?.code)) {
    return (
      `Cannot reach the YaviControl bridge at http://${HOST}:${DEFAULT_PORT}.\n` +
      "Start it with: node bridge/server.js"
    );
  }
  return error?.message || String(error);
}

function printUsage() {
  console.log(`YaviControl CLI

Usage:
  node tools/yavi.js health
  node tools/yavi.js doctor
  node tools/yavi.js commands
  node tools/yavi.js open https://example.com          # open URL in a new tab
  node tools/yavi.js nav https://example.com           # navigate the active tab (browser_navigate)
  node tools/yavi.js command tabs.query '{"active":true,"currentWindow":true}'
  node tools/yavi.js command browser_press_key '{"key":"Enter"}'
  node tools/yavi.js command browser_click '{"selector":"#submit"}'        # trusted CDP click by default
  node tools/yavi.js command browser_type '{"selector":"[contenteditable]","text":"hello"}'
  node tools/yavi.js eval active "document.title"
  node tools/yavi.js cdp 123 Runtime.evaluate '{"expression":"location.href","returnByValue":true}'
  node tools/yavi.js screenshot active screenshot.png
`);
}
