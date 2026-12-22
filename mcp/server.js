#!/usr/bin/env node
// YaviControl MCP server — the Claude Code front-end.
//
// Claude Code spawns this over stdio. It exposes the high-level `browser_*`
// tools and forwards each call to the always-on YaviControl bridge (the hub)
// over localhost HTTP (POST /command). The hub relays the command to the
// Chrome extension and returns the result. If no bridge is running, this
// server starts one so Claude Code works without any manual setup.

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const BRIDGE_ENTRY = path.join(ROOT, "bridge", "server.js");
const LAUNCHER_ENTRY = path.join(ROOT, "tools", "launch-chrome.js");

// Inside a single-executable build there are no .js files on disk, so spawning
// `node bridge/server.js` cannot work — the executable must re-invoke itself
// with a subcommand instead. node:sea only exists on newer Node, and running
// from source on Node 18 is still supported, so probe for it defensively.
const IS_SEA = (() => {
  try {
    return createRequire(import.meta.url)("node:sea").isSea();
  } catch {
    return false;
  }
})();

// Args and cwd for re-launching ourselves. The children outlive this process,
// and Windows locks the folder a program runs in. Running them from our own
// folder would stop npm from updating or removing it.
const BRIDGE_SPAWN_ARGS = IS_SEA ? ["bridge"] : [BRIDGE_ENTRY];
const LAUNCHER_SPAWN_ARGS = IS_SEA ? ["launch-chrome"] : [LAUNCHER_ENTRY];
const SPAWN_CWD = os.homedir();

const PORT = Number(process.env.YAVICONTROL_PORT || 32177);
const HOST = process.env.YAVICONTROL_HOST || "127.0.0.1";
const SESSION_ID = process.env.YAVICONTROL_SESSION_ID || "";

// --- HTTP client for the hub --------------------------------------------

function requestJson(method, pathname, body) {
  const data = body ? JSON.stringify(body) : "";
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: HOST,
      port: PORT,
      path: pathname,
      method,
      headers: data
        ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) }
        : undefined,
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        let payload;
        try { payload = raw ? JSON.parse(raw) : {}; }
        catch (e) { return reject(e); }
        // The hub returns 4xx/5xx for bridge-level failures (no extension,
        // timeout). Surface the message; extension-level errors come back as
        // 200 with { ok: false } and are handled by the caller.
        if (res.statusCode >= 400) {
          const err = new Error(payload.error?.message || `HTTP ${res.statusCode}`);
          err.payload = payload;
          return reject(err);
        }
        resolve(payload);
      });
    });
    req.on("error", reject);
    req.setTimeout(method === "POST" ? 50000 : 5000, () => {
      req.destroy(new Error(`Bridge request timed out: ${method} ${pathname}`));
    });
    if (data) req.write(data);
    req.end();
  });
}

function getHealth() {
  return requestJson("GET", "/health");
}

async function postCommand(command, params) {
  const body = {
    command,
    params,
    ...(SESSION_ID ? { sessionId: SESSION_ID } : {})
  };
  let lastError;
  try {
    return await requestJson("POST", "/command", body);
  } catch (error) {
    lastError = error;
    if (isConnectionError(error)) {
      const ready = await ensureBridgeShared();
      if (!ready) {
        throw new Error(`Could not reach or start the YaviControl bridge on ${HOST}:${PORT}.`);
      }
      try {
        return await requestJson("POST", "/command", body);
      } catch (retryError) {
        lastError = retryError;
      }
    }
    // A "no extension" 503 means the command was never delivered to Chrome,
    // so a single retry after recovery can never double-execute it. Any other
    // error (e.g. "disconnected before the command completed") may have run,
    // so it is surfaced as-is instead of being retried.
    if (isNoExtensionError(lastError)) {
      const connected = await ensureExtensionConnectedShared();
      if (connected) {
        return requestJson("POST", "/command", body);
      }
      throw new Error(
        "No Chrome with the YaviControl extension is connected and auto-launch " +
        "did not bring one up. Start it manually with: node tools/launch-chrome.js"
      );
    }
    throw lastError;
  }
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
let bridgeStartPromise = null;

function isConnectionError(error) {
  return ["ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH"].includes(error?.code);
}

function ensureBridgeShared() {
  if (!bridgeStartPromise) {
    bridgeStartPromise = ensureBridge().finally(() => {
      bridgeStartPromise = null;
    });
  }
  return bridgeStartPromise;
}

// Ensure a bridge is listening. If not, spawn one detached so it outlives this
// MCP process and stays available to the Codex/CLI client too.
async function ensureBridge() {
  const health = await getHealth().catch(() => null);
  if (health?.ok && health.bridge?.name === "YaviControl") return true;
  if (health?.ok) {
    console.error(
      `[yavicontrol-mcp] port ${PORT} is occupied by a different service.`
    );
    return false;
  }

  const child = spawn(process.execPath, BRIDGE_SPAWN_ARGS, {
    cwd: SPAWN_CWD,
    env: { ...process.env, YAVICONTROL_HOST: HOST, YAVICONTROL_PORT: String(PORT) },
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();

  const startedAt = Date.now();
  while (Date.now() - startedAt < 10000) {
    const next = await getHealth().catch(() => null);
    if (next?.ok && next.bridge?.name === "YaviControl") return true;
    await delay(250);
  }
  return false;
}

// --- Extension recovery ---------------------------------------------------
// The bridge can be up while no Chrome extension is connected (Chrome closed,
// service worker asleep). Wait for a reconnect and auto-launch the managed
// Chrome profile when needed.

function isNoExtensionError(error) {
  const message = error?.payload?.error?.message || error?.message || "";
  return message.includes("No YaviControl extension is connected");
}

function autolaunchEnabled() {
  const value = String(process.env.YAVICONTROL_AUTOLAUNCH || "").toLowerCase();
  return !["0", "false", "off", "no"].includes(value);
}

async function waitForExtensionConnected(timeoutMs) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const health = await getHealth().catch(() => null);
    if (health?.extension?.connected) return true;
    await delay(500);
  }
  return false;
}

let extensionRecoveryPromise = null;
function ensureExtensionConnectedShared() {
  if (!extensionRecoveryPromise) {
    extensionRecoveryPromise = ensureExtensionConnected().finally(() => {
      extensionRecoveryPromise = null;
    });
  }
  return extensionRecoveryPromise;
}

// The extension's keepalive alarm reconnects within ~30s if Chrome is open, so
// give a short grace window first; only then launch the managed Chrome profile.
async function ensureExtensionConnected() {
  if (await waitForExtensionConnected(8000)) return true;
  if (!autolaunchEnabled()) return false;
  console.error("[yavicontrol-mcp] no extension connected; launching the managed Chrome profile.");
  const child = spawn(process.execPath, LAUNCHER_SPAWN_ARGS, {
    cwd: SPAWN_CWD,
    env: { ...process.env, YAVICONTROL_HOST: HOST, YAVICONTROL_PORT: String(PORT) },
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();
  return waitForExtensionConnected(45000);
}

// --- Tool definitions (mirror the extension's browser_* handlers) --------

// Every page-level tool accepts an optional tabId so agents can drive a
// background tab without stealing the tab the user is looking at.
const TAB_ID_PROP = {
  tabId: {
    type: "number",
    description: "Optional tab id (from browser_list_tabs) to act on. Defaults to the active tab.",
  },
};

const tools = [
  {
    name: "browser_navigate",
    description: "Navigate a browser tab (active tab by default) to a URL and wait for it to finish loading.",
    inputSchema: {
      type: "object",
      properties: { url: { type: "string", description: "Full URL including https://" }, ...TAB_ID_PROP },
      required: ["url"],
    },
  },
  {
    name: "browser_screenshot",
    description:
      "Capture a PNG screenshot of the active tab. The image is automatically scaled so " +
      "1 image pixel = 1 CSS pixel, so any coordinate you read from it can be passed directly " +
      "to browser_click x/y regardless of Windows display scaling or page zoom. The reply " +
      "includes the viewport size.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: {
          type: "number",
          description: "Optional tab id — must be the tab visible in its window (capture is screen-based). Use browser_switch_tab first for background tabs.",
        },
      },
    },
  },
  {
    name: "browser_get_content",
    description: "Snapshot of a page (active tab by default): url, title, and visible text. Set includeHtml=true to also receive outerHTML (truncated).",
    inputSchema: {
      type: "object",
      properties: { includeHtml: { type: "boolean", default: false }, ...TAB_ID_PROP },
    },
  },
  {
    name: "browser_click",
    description:
      "Click on the page. Works on any website, any element. Clicks are TRUSTED by default: real browser input via CDP (works on reCAPTCHA, Stripe, Turnstile, React, etc.), falling back to synthetic in-page events automatically if the debugger is unavailable.\n" +
      "- Provide `selector` (CSS) OR `x`+`y` (CSS viewport pixels). Selector resolution pierces open shadow roots.\n" +
      "- `x`/`y` match browser_screenshot image pixels 1:1 because screenshots are auto-scaled to CSS pixels.\n" +
      "- `button`: 'left' (default), 'middle', or 'right'.\n" +
      "- `clickCount`: 1 (default), 2 for double, 3 for triple.\n" +
      "- `modifiers`: object with optional `ctrl`, `shift`, `alt`, `meta` (booleans).\n" +
      "- `allFrames: true` searches every injectable frame, then clicks only when exactly one frame matches.\n" +
      "- The result includes `elementAtPoint` so you can detect overlays covering the target.",
    inputSchema: {
      type: "object",
      properties: {
        selector:   { type: "string",  description: "CSS selector; pierced through open shadow roots." },
        x:          { type: "number",  description: "Viewport x in CSS pixels (alternative to selector)." },
        y:          { type: "number",  description: "Viewport y in CSS pixels (alternative to selector)." },
        button:     { type: "string",  enum: ["left", "middle", "right"], default: "left" },
        clickCount: { type: "number",  default: 1, minimum: 1, maximum: 3 },
        modifiers:  {
          type: "object",
          properties: {
            ctrl:  { type: "boolean" },
            shift: { type: "boolean" },
            alt:   { type: "boolean" },
            meta:  { type: "boolean" },
          },
        },
        mode:       { type: "string", enum: ["auto", "trusted", "synthetic"], default: "auto", description: "auto (default) = real trusted CDP click with automatic synthetic fallback; trusted = CDP only; synthetic = in-page JS events only." },
        detach:     { type: "boolean", default: false, description: "Detach the debugger after the click instead of keeping it attached for the session." },
        trusted:    { type: "boolean", default: false, description: "Use chrome.debugger CDP for a real isTrusted=true click." },
        allFrames:  { type: "boolean", default: false, description: "Search all frames and click the single unambiguous selector match." },
        ...TAB_ID_PROP,
      },
    },
  },
  {
    name: "browser_type",
    description:
      "Type text into a field. Works on input, textarea, AND contenteditable rich editors " +
      "(Gmail, Facebook, Google Docs-style) — rich editors automatically use trusted CDP " +
      "keyboard insertion. Set submit=true to press Enter / submit the form.",
    inputSchema: {
      type: "object",
      properties: {
        selector: { type: "string" },
        text: { type: "string" },
        submit: { type: "boolean", default: false },
        clear: { type: "boolean", default: true, description: "Replace existing content (default). false = append/insert at caret." },
        trusted: { type: "boolean", default: false, description: "Force real CDP keyboard input even for plain inputs." },
        ...TAB_ID_PROP,
      },
      required: ["selector", "text"],
    },
  },
  {
    name: "browser_evaluate",
    description: "Run JavaScript in the page (MAIN world) and return the JSON-serializable result. Use 'return' for the value, e.g. 'return document.title'.",
    inputSchema: {
      type: "object",
      properties: { code: { type: "string" }, ...TAB_ID_PROP },
      required: ["code"],
    },
  },
  {
    name: "browser_wait_for",
    description: "Wait until a CSS selector matches an element on the page.",
    inputSchema: {
      type: "object",
      properties: {
        selector: { type: "string" },
        timeoutMs: { type: "number", default: 10000 },
        ...TAB_ID_PROP,
      },
      required: ["selector"],
    },
  },
  {
    name: "browser_scroll",
    description:
      "Scroll the page or an element. Selector alone scrolls it into view; selector + x/y " +
      "scrolls INSIDE that element's own scroll container; x/y alone scrolls the window; " +
      "trusted=true sends a real wheel event.",
    inputSchema: {
      type: "object",
      properties: {
        selector: { type: "string" },
        x: { type: "number", default: 0 },
        y: { type: "number", default: 0 },
        trusted: { type: "boolean", default: false, description: "Dispatch a real mouse-wheel event via CDP at the viewport center (or atX/atY) — for virtualized lists and scroll-hijacking pages." },
        atX: { type: "number" },
        atY: { type: "number" },
        ...TAB_ID_PROP,
      },
    },
  },
  {
    name: "browser_list_tabs",
    description: "List all open tabs across all windows.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "browser_switch_tab",
    description: "Activate a tab by id (from browser_list_tabs).",
    inputSchema: {
      type: "object",
      properties: { tabId: { type: "number" } },
      required: ["tabId"],
    },
  },
  {
    name: "browser_back",
    description: "Navigate back in a tab's history (active tab by default).",
    inputSchema: { type: "object", properties: { ...TAB_ID_PROP } },
  },
  {
    name: "browser_forward",
    description: "Navigate forward in a tab's history (active tab by default).",
    inputSchema: { type: "object", properties: { ...TAB_ID_PROP } },
  },
  {
    name: "browser_press_key",
    description: "Press a keyboard key as real trusted input via CDP (Enter, Tab, Escape, Backspace, Delete, ArrowUp/Down/Left/Right, Home, End, PageUp, PageDown, Space, or any single character). Supports modifiers and repeat.",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", description: "Key name (e.g. 'Enter', 'Tab', 'ArrowDown') or a single character." },
        modifiers: {
          type: "object",
          properties: {
            ctrl: { type: "boolean" }, shift: { type: "boolean" },
            alt: { type: "boolean" }, meta: { type: "boolean" },
          },
        },
        repeat: { type: "number", default: 1, minimum: 1, maximum: 20 },
        ...TAB_ID_PROP,
      },
      required: ["key"],
    },
  },
];

// --- MCP server wiring ---------------------------------------------------

const server = new Server(
  { name: "yavicontrol", version: "1.0.2" },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args } = req.params;
  try {
    const payload = await postCommand(name, args || {});

    // Extension-level failure comes back as 200 with { ok: false }.
    if (payload && payload.ok === false) {
      throw new Error(payload.error?.message || "extension error");
    }
    const data = payload.result;

    if (name === "browser_screenshot" && data?.dataUrl) {
      const base64 = data.dataUrl.split(",")[1] || "";
      const vp = data.viewport;
      const viewportNote = vp
        ? ` Viewport ${vp.width}x${vp.height} CSS px (devicePixelRatio ${vp.devicePixelRatio}); image is scaled 1:1 to CSS pixels — click coordinates map directly.`
        : "";
      return {
        content: [
          { type: "image", data: base64, mimeType: "image/png" },
          { type: "text", text: `Screenshot of ${data.url || "active tab"}.${viewportNote}` },
        ],
      };
    }

    return {
      content: [{
        type: "text",
        text: typeof data === "string" ? data : JSON.stringify(data ?? null, null, 2),
      }],
    };
  } catch (e) {
    return {
      content: [{ type: "text", text: `Error: ${e.message}` }],
      isError: true,
    };
  }
});

const initialBridgeCheck = ensureBridgeShared();
const transport = new StdioServerTransport();

// Startup runs inside an async IIFE rather than using top-level await. The
// installer build bundles this module to CommonJS, which has no equivalent,
// and esbuild refuses the file outright. Behaviour is unchanged: connect still
// completes before the readiness log, and a failure still terminates the
// process rather than leaving a half-started server.
void (async () => {
  try {
    await server.connect(transport);
  } catch (error) {
    console.error("[yavicontrol-mcp] failed to start MCP transport:", error);
    process.exit(1);
  }
  console.error("[yavicontrol-mcp] MCP transport ready; checking the local browser bridge.");
})();

void initialBridgeCheck.then(async (ready) => {
  if (!ready) {
    console.error(
      `[yavicontrol-mcp] bridge unavailable on ${HOST}:${PORT}; ` +
      "tool calls will retry automatically."
    );
    return;
  }

  const health = await getHealth().catch(() => null);
  if (health?.extension?.connected) {
    console.error("[yavicontrol-mcp] browser ready.");
  } else {
    console.error("[yavicontrol-mcp] bridge ready; waiting for the Chrome extension.");
  }
});
