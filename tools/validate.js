#!/usr/bin/env node
// Static validation of the YaviControl project: required files exist, the
// manifest is well-formed, and the merged extension carries both command
// families (high-level browser_* for Claude Code, low-level for Codex).

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");

// Chrome derives an unpacked extension's ID from the install path unless the
// manifest pins a public key. This is the ID the pinned key must produce.
const EXTENSION_ID = "kjgcjhjkedeiliffkaajbmbaenifdcna";

const root = path.resolve(__dirname, "..");
const requiredFiles = [
  "extension/manifest.json",
  "extension/background.js",
  "extension/popup.html",
  "extension/popup.js",
  "extension/styles.css",
  "bridge/server.js",
  "mcp/server.js",
  "mcp/package.json",
  "start-bridge.cmd",
  "start-yavichrome.cmd",
  "tools/launch-chrome.js",
  "tools/smoke.js",
  "tools/test.js",
  "tools/yavi.js",
  "README.md",
  "package.json"
];

for (const relativePath of requiredFiles) {
  const absolutePath = path.join(root, relativePath);
  if (!fs.existsSync(absolutePath)) {
    throw new Error(`Missing required file: ${relativePath}`);
  }
}

const manifest = JSON.parse(fs.readFileSync(path.join(root, "extension/manifest.json"), "utf8"));
assert(manifest.manifest_version === 3, "manifest_version must be 3.");
assert(manifest.name === "YaviControl", "Extension name must be YaviControl.");
assert(manifest.background?.service_worker === "background.js", "Background service worker must be background.js.");
assert(manifest.permissions.includes("debugger"), "Manifest must include debugger permission.");
assert(manifest.permissions.includes("scripting"), "Manifest must include scripting permission.");
assert(manifest.host_permissions.includes("<all_urls>"), "Manifest must include <all_urls> host permission.");
assert(manifest.content_security_policy?.extension_pages?.includes("ws://127.0.0.1:*"), "Manifest must allow localhost WebSocket bridge connections.");
assert(typeof manifest.key === "string" && manifest.key.length > 0, "Manifest must pin the extension ID with a key.");
assert(deriveExtensionId(manifest.key) === EXTENSION_ID, `Manifest key must derive extension ID ${EXTENSION_ID}.`);

// Chrome uses each size in a different surface: 16 toolbar, 32 Windows hiDPI,
// 48 the extensions page, 128 install and store. Ship all four or Chrome
// downscales one on the fly and the toolbar button turns fuzzy.
for (const size of [16, 32, 48, 128]) {
  const relativePath = `icons/icon${size}.png`;
  assert(manifest.icons?.[size] === relativePath, `Manifest icons must map ${size} to ${relativePath}.`);
  assert(manifest.action?.default_icon?.[size] === relativePath, `Manifest action.default_icon must map ${size} to ${relativePath}.`);
  const iconPath = path.join(root, "extension", relativePath);
  assert(fs.existsSync(iconPath), `Missing icon file: extension/${relativePath}.`);
  assert(readPngSize(iconPath) === size, `extension/${relativePath} must be ${size}x${size} pixels.`);
}
for (const unusedPermission of ["bookmarks", "clipboardRead", "contextMenus", "notifications", "tabGroups", "webRequest"]) {
  assert(!manifest.permissions.includes(unusedPermission), `Manifest must not request unused permission: ${unusedPermission}.`);
}

const background = fs.readFileSync(path.join(root, "extension/background.js"), "utf8");
assert(background.includes("ws://127.0.0.1:32177/ws"), "Background must use the default localhost bridge URL.");
assert(!background.includes(root.replace(/\\/g, "\\\\")), "Background must not contain an absolute project path.");
assert(background.includes('name: "YaviControl"'), "Background must announce itself as YaviControl.");
// Proof of the merge: both command families are handled.
assert(background.includes('case "browser_navigate":'), "Background must handle the high-level browser_* tools (Claude Code).");
assert(background.includes('case "debugger.command":'), "Background must handle the low-level Chrome/CDP surface (Codex).");
assert(background.includes('case "chrome.call":'), "Background must handle the chrome.call escape hatch.");
assert(background.includes("connectToBridge({ force: true })"), "Manual reconnect must support a forced one-shot connection.");
assert(!background.includes("try { el.click(); }"), "Synthetic clicks must not activate an element twice.");
assert(background.includes("bridgeMessageQueue"), "Bridge commands must be serialized to prevent unsafe interleaving.");
assert(background.includes("INTERNAL_STORAGE_KEYS"), "Raw storage commands must preserve connection settings.");
assert(background.includes("CONNECT_TIMEOUT_MS"), "Background must time out stalled connection attempts.");
assert(background.includes("BRIDGE_RESPONSE_TIMEOUT_MS"), "Background must detect silent bridge sockets.");
assert(background.includes("pulseBridgeKeepAlive"), "Background must run a heartbeat watchdog.");
assert(background.includes("runWithLimit(message.command"), "Every bridge command must run with a time limit.");
assert(background.includes("dropUnfinishedCommands();"), "A new bridge connection must not inherit a stuck command.");
assert(background.includes("whileDrawn(run"), "Calls that wait for a drawn page must be stopped when the page is not on screen.");
assert(background.includes('case "browser_press_key":'), "Background must handle trusted key presses.");
assert(background.includes('"browser_press_key"'), "Capabilities must list browser_press_key.");

const popupHtml = fs.readFileSync(path.join(root, "extension/popup.html"), "utf8");
const popupJs = fs.readFileSync(path.join(root, "extension/popup.js"), "utf8");
const popupCss = fs.readFileSync(path.join(root, "extension/styles.css"), "utf8");
assert(popupHtml.includes('<form id="settingsForm">'), "Popup settings must use a keyboard-submittable form.");
assert(popupHtml.includes('role="status"') && popupHtml.includes('aria-live="polite"'), "Popup status must be announced accessibly.");
assert(popupHtml.includes('<fieldset id="settingsFieldset" disabled>'), "Popup controls must stay disabled until settings hydrate.");
assert(/<input id="autoReconnect"[^>]*\schecked[^>]*\sdisabled(?:\s|>)/.test(popupHtml), "Always-on reconnect must be visibly enabled and locked.");
assert(popupJs.includes("savedSettings") && popupJs.includes("dirty"), "Popup must protect unsaved settings from status polling.");
assert(!popupJs.includes("setInterval("), "Popup polling must not overlap through setInterval.");
assert(popupCss.includes(":focus-visible"), "Popup controls must have deliberate keyboard focus styles.");
assert(popupCss.includes("prefers-reduced-motion"), "Popup must respect reduced-motion preferences.");

const server = fs.readFileSync(path.join(root, "bridge/server.js"), "utf8");
assert(server.includes("originMatch") && server.includes("[a-p]{32}"), "Bridge must restrict WebSocket clients to Chrome extensions.");
assert(server.includes("127.0.0.1"), "Bridge must bind to localhost by default.");
assert(server.includes("YAVICONTROL_PORT"), "Bridge must read the YAVICONTROL_PORT env var.");
assert(server.includes("Browser-originated HTTP commands are not allowed."), "Bridge must reject browser-originated HTTP commands.");
assert(server.includes('peer.sendJson({ type: "pong"'), "Bridge must acknowledge extension heartbeat pings.");
assert(server.includes("Content-Type: application/json"), "Bridge must require JSON command requests.");
assert(server.includes("entry.peer !== peer"), "Bridge responses must be bound to the originating extension peer.");
assert(server.includes('"browser_press_key"'), "Bridge command list must include browser_press_key.");

const mcp = fs.readFileSync(path.join(root, "mcp/server.js"), "utf8");
assert(mcp.includes("@modelcontextprotocol/sdk"), "MCP server must use the MCP SDK.");
assert(mcp.includes("/command"), "MCP server must forward tool calls to the bridge over HTTP.");
assert(mcp.includes("ensureBridge"), "MCP server must ensure a bridge is running.");
assert(mcp.includes("browser_press_key"), "MCP server must expose browser_press_key.");

const mcpPackage = JSON.parse(fs.readFileSync(path.join(root, "mcp/package.json"), "utf8"));
assert(mcpPackage.type === "module", "MCP package must be an ES module.");
assert(mcpPackage.dependencies?.["@modelcontextprotocol/sdk"], "MCP package must depend on the MCP SDK.");

const smoke = fs.readFileSync(path.join(root, "tools/smoke.js"), "utf8");
assert(smoke.includes("YaviControl isolated bridge smoke test passed."), "Smoke test must verify an isolated local bridge.");
const tests = fs.readFileSync(path.join(root, "tools/test.js"), "utf8");
assert(tests.includes("popupStateManagement"), "Regression tests must cover popup state management.");
assert(tests.includes("backgroundReconnect"), "Regression tests must cover forced manual reconnect.");
assert(tests.includes("bridgeHandshakeGate"), "Regression tests must cover the WebSocket hello gate.");
assert(tests.includes("stuckCommands"), "Regression tests must cover stuck commands.");
assert(tests.includes("pagesOffScreen"), "Regression tests must cover calls that wait for a page that is not on screen.");
assert(tests.includes("movingPage"), "Regression tests must cover clicks on a page that is still scrolling.");

const launcher = fs.readFileSync(path.join(root, "tools/launch-chrome.js"), "utf8");
assert(launcher.includes("Extensions.loadUnpacked"), "Chrome launcher must use CDP Extensions.loadUnpacked.");
assert(launcher.includes("--remote-debugging-pipe"), "Chrome launcher must use a CDP pipe.");
assert(launcher.includes("--enable-unsafe-extension-debugging"), "Chrome launcher must enable extension debugging.");
assert(launcher.includes("manualReconnectWithAutoDisabled"), "Chrome verification must cover forced manual reconnect.");
assert(launcher.includes("--silent-debugger-extension-api"), "Chrome launcher must suppress the debugger infobar for stable click geometry.");

for (const relativePath of [
  "extension/background.js",
  "extension/popup.js",
  "bridge/server.js",
  "mcp/server.js",
  "tools/ci.js",
  "tools/launch-chrome.js",
  "tools/smoke.js",
  "tools/test.js",
  "tools/yavi.js"
]) {
  const check = spawnSync(process.execPath, ["--check", path.join(root, relativePath)], {
    encoding: "utf8",
    windowsHide: true
  });
  assert(check.status === 0, `JavaScript syntax check failed for ${relativePath}: ${check.stderr}`);
}

console.log("YaviControl validation passed.");

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

// Width from the PNG IHDR chunk: 8-byte signature, 4-byte length, "IHDR", then
// width and height as big-endian uint32. Returns null unless the image is
// square, so a lopsided icon fails the caller's size check.
function readPngSize(iconPath) {
  const header = Buffer.alloc(24);
  const fd = fs.openSync(iconPath, "r");
  try {
    fs.readSync(fd, header, 0, 24, 0);
  } finally {
    fs.closeSync(fd);
  }
  if (header.toString("ascii", 12, 16) !== "IHDR") return null;
  const width = header.readUInt32BE(16);
  return width === header.readUInt32BE(20) ? width : null;
}

// sha256 of the SPKI DER public key; the first 16 bytes, hex encoded, with the
// digits 0-9a-f remapped onto a-p.
function deriveExtensionId(manifestKey) {
  const digest = crypto.createHash("sha256").update(Buffer.from(manifestKey, "base64")).digest();
  return [...digest.subarray(0, 16)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")
    .replace(/[0-9a-f]/g, (hex) => String.fromCharCode(97 + parseInt(hex, 16)));
}
