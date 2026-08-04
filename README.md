# YaviControl

One Chrome extension and one local bridge that lets **both** Claude Code and
Codex drive your browser. It merges two earlier projects (an MCP-based
browser-control server for Claude Code, and an HTTP/CLI bridge for Codex) into a
single extension that speaks both command vocabularies.

```
Claude Code ─stdio(MCP)─▶ mcp/server.js ─HTTP─┐
                           ├─▶ bridge/server.js ─WS─▶ YaviControl extension ─▶ Chrome
Codex / CLI ─HTTP POST────── tools/yavi.js ───┘   (hub: HTTP + WS, dependency-free)
```

- **`extension/`** – the single Manifest V3 extension. It connects to the bridge
  over WebSocket and executes commands. It handles the high-level `browser_*`
  tools *and* the low-level `tabs.*` / `windows.*` / `debugger.*` / `chrome.call`
  surface.
- **`bridge/server.js`** – the always-on "hub". A dependency-free localhost
  server: HTTP `POST /command` for callers, and a WebSocket endpoint (`/ws`) the
  extension connects to. It relays commands to the extension and returns results.
  It heartbeats its WebSocket peers and culls stale connections, so a crashed
  Chrome never leaves a ghost session behind.
- **`mcp/server.js`** – the Claude Code front-end. An MCP server (stdio) that
  Claude Code spawns; it forwards the `browser_*` tools to the hub over HTTP and
  starts the hub automatically if it isn't already running. If no extension is
  connected, it also launches the managed Chrome profile automatically (set
  `YAVICONTROL_AUTOLAUNCH=0` to disable).
- **`tools/yavi.js`** – the Codex / terminal front-end. A CLI over the HTTP hub.
- **`tools/launch-chrome.js`** – starts the hub and loads the unpacked extension
  via the supported CDP `Extensions.loadUnpacked` path (works on Chrome 137+).

The extension contains no absolute project paths. It connects to
`ws://127.0.0.1:32177/ws`, so the project can live in any folder.

## Quick start

From the project folder:

```powershell
npm.cmd --prefix mcp install
node tools/launch-chrome.js
```

The launcher starts the local bridge, opens a dedicated Chrome profile, loads
the extension, and verifies the connection. In another terminal, confirm that
the complete path is ready:

```powershell
node tools/yavi.js doctor
```

`[READY] Browser control is available.` means both the bridge and Chrome
extension are connected. On macOS or Linux, use `npm` instead of `npm.cmd`.

## Requirements

- Google Chrome 116 or newer.
- Node.js 18 or newer.

## Install dependencies

The hub and CLI are dependency-free. Only the MCP server needs packages:

```powershell
cd mcp
npm.cmd install
```

## Load the extension

Either load it manually:

1. Open `chrome://extensions`.
2. Enable **Developer mode**.
3. Click **Load unpacked** and select the `extension/` folder.
4. Keep the local bridge running. The action badge shows **ON** in green when
   connected.

…or use the launcher (recommended on Chrome 137+, which removed
`--load-extension` from branded Chrome). It starts the bridge, opens Chrome with
a dedicated profile, and loads the extension over CDP:

```powershell
node tools/launch-chrome.js
```

The launcher also passes `--silent-debugger-extension-api`,
`--no-default-browser-check`, and `--hide-crash-restore-bubble`, so the
chrome.debugger infobar never shifts page geometry (keeping trusted clicks
accurate) and startup bubbles never cover the page.

The dedicated profile lives outside the project at
`%LOCALAPPDATA%\YaviControl\ChromeProfile`.

Windows shortcut: double-click `start-yavichrome.cmd`, or run `npm run chrome`.

### Extension ID

The extension ID is pinned to:

```
kjgcjhjkedeiliffkaajbmbaenifdcna
```

Chrome normally derives an unpacked extension's ID from its install path, so the
ID would otherwise change per machine and whenever the folder moves. The `key`
field in `extension/manifest.json` holds the public half of an RSA keypair, and
Chrome derives the ID from that instead — the same ID everywhere, unpacked or
packed. `node tools/validate.js` re-derives the ID from the manifest key and
fails if the two ever drift apart.

The matching private key (`yavicontrol-key.pem`) is **not** in the repository.
It is only needed to sign a `.crx`; the pinned ID survives without it. To sign a
release build:

```powershell
chrome.exe --pack-extension=extension --pack-extension-key=yavicontrol-key.pem
```

### Extension popup

Choose the YaviControl toolbar action to see the live bridge state, reconnect,
or change the local WebSocket URL. The popup protects unsaved edits from status
refreshes, restores the saved auto-reconnect preference, and keeps manual
Reconnect available even when automatic retries are paused.

The bridge URL is intentionally limited to `ws://127.0.0.1:<port>/ws` or
`ws://localhost:<port>/ws`. If you change `YAVICONTROL_PORT`, save the
matching URL in the popup.

## Use it from Claude Code (MCP)

Register the MCP server once, pointing at this project's `mcp/server.js`:

```bash
claude mcp add --transport stdio yavicontrol -- node "$PWD/mcp/server.js"
```

Or add it to `~/.claude.json`:

```json
{
  "mcpServers": {
    "yavicontrol": {
      "type": "stdio",
      "command": "node",
      "args": ["C:/path/to/YaviControl/mcp/server.js"]
    }
  }
}
```

Replace the example JSON path with the absolute path to this project.

Restart Claude Code and run `/mcp` to confirm `yavicontrol` is connected. Then
ask things like *"Go to news.ycombinator.com and list the top 5 story titles"*.
The MCP server starts the hub automatically, and if no extension is connected
it launches the managed Chrome profile for you too, so you don't need a
separate terminal. Set `YAVICONTROL_AUTOLAUNCH=0` to disable the Chrome
auto-launch.

**Tools:** `browser_navigate`, `browser_screenshot`, `browser_get_content`,
`browser_click`, `browser_type`, `browser_press_key`, `browser_evaluate`,
`browser_wait_for`, `browser_scroll`, `browser_list_tabs`,
`browser_switch_tab`, `browser_back`, `browser_forward`.

## Use it from Codex / terminal (HTTP + CLI)

Start the hub (if the launcher or MCP server hasn't already):

```powershell
node bridge/server.js
```

or `npm start` / double-click `start-bridge.cmd`. Change the port with
`$env:YAVICONTROL_PORT = "32200"` (then update the bridge URL in the popup).

Then drive Chrome with the CLI:

```powershell
node tools/yavi.js health
node tools/yavi.js commands
node tools/yavi.js open https://example.com
node tools/yavi.js nav https://example.com
node tools/yavi.js command tabs.query '{"active":true,"currentWindow":true}'
node tools/yavi.js command browser_press_key '{"key":"Enter"}'
node tools/yavi.js command browser_click '{"selector":"#submit"}'        # trusted CDP click by default
node tools/yavi.js command browser_type '{"selector":"[contenteditable]","text":"hello"}'
node tools/yavi.js eval active "document.title"
node tools/yavi.js cdp 123 Runtime.evaluate '{"expression":"location.href","returnByValue":true}'
node tools/yavi.js screenshot active screenshot.png
```

### HTTP API

`POST /command`:

```json
{ "command": "tabs.query", "params": { "active": true, "currentWindow": true } }
```

If more than one Chrome profile is connected, `GET /health` lists each
`extension.sessions[].sessionId`. Add that `sessionId` to the command body,
or set `YAVICONTROL_SESSION_ID` for the CLI/MCP process, so commands cannot
silently target the wrong profile.

Successful responses:

```json
{ "id": "cmd-...", "type": "response", "ok": true, "result": [] }
```

Both front-ends converge on the same hub, so Claude Code and Codex can share one
running browser.

## Control surface

The single extension handles two families of commands:

**High-level (ergonomic, used by Claude Code):** the `browser_*` tools above —
shadow-DOM-piercing clicks and wait/scroll helpers, plus:

- `browser_click` is **trusted by default** (mode `"auto"`): a real CDP click
  that works on reCAPTCHA/Stripe/Turnstile, with an automatic synthetic-click
  fallback. `x`/`y` coordinates are CSS pixels, matching screenshot pixels 1:1.
- `browser_press_key` sends trusted CDP key presses (Enter, Tab, arrows, …).
- `browser_type` types into regular inputs **and** contenteditable rich
  editors (Gmail, Notion, Docs-style) via CDP.
- `browser_screenshot` auto-scales the PNG so 1 image pixel = 1 CSS pixel —
  fixing the Windows DPI/zoom "clicking at the wrong place" problem — and
  returns `{ dataUrl, url, viewport }`.

**Low-level (raw Chrome + CDP, used by Codex):**

- `tabs.*` and `windows.*` for navigation and window control.
- `scripting.execute` for injected script functions.
- `debugger.*` for raw Chrome Debugger Protocol access.
- `input.click` / `input.type` via the debugger protocol.
- `cookies.getAll`, `history.search`, `downloads.download`, `storage.*`.
- `chrome.call` to call any available Chrome extension API by path.

Run `node tools/yavi.js commands` for the live list.

## Troubleshooting

Start with:

```powershell
node tools/yavi.js doctor
```

| Symptom | Recovery |
| --- | --- |
| Bridge is not reachable | Run `node bridge/server.js`, or use `node tools/launch-chrome.js` to start the full stack. |
| Bridge is running but Chrome is not connected | Open the managed profile with `node tools/launch-chrome.js`, or confirm the unpacked extension is enabled. |
| Popup says Auto reconnect is paused | Choose **Reconnect** for a one-time connection, or enable **Auto reconnect** and save. |
| More than one Chrome session is connected | Run `node tools/yavi.js doctor`, then set `YAVICONTROL_SESSION_ID` to the listed session you want to control. |
| Port is already in use | Reuse the running bridge, or set `YAVICONTROL_PORT` and save the same port in the popup URL. |
| Extension was updated while the popup was open | Close and reopen the popup so it can bind to the new service worker. |
| A Chrome internal page cannot be controlled | Navigate to a regular `http://` or `https://` page; Chrome blocks extensions on internal and Web Store pages. |

## Validate

```powershell
node tools/validate.js   # static checks
node tools/smoke.js      # isolated bridge + request-protection checks
node tools/test.js       # popup/reconnect/bridge regression tests
node tools/launch-chrome.js --temp-profile --exit-after-verify  # full handshake
node tools/launch-chrome.js --temp-profile --exit-after-verify --popup-screenshot=popup-preview.png  # rendered popup interaction check
```

## Security notes

This is authorized local browser automation for a single operator. It requests
broad Chrome permissions and exposes raw CDP for maximum practical control.

- The bridge refuses non-loopback hosts. HTTP commands require
  `Content-Type: application/json` and reject browser `Origin` headers, which
  prevents drive-by web pages from sending command requests. WebSocket clients
  must identify with a matching `chrome-extension://<extension-id>` origin.
  Any local process that can reach the bridge can still drive your browser by
  design, so run only software you trust.
- `browser_evaluate` (and `scripting.execute` / `debugger.eval`) run arbitrary
  JavaScript in the page **by design** — that is the feature. `browser_evaluate`
  runs in the page's MAIN world and can be blocked by a strict page CSP; use
  `debugger.eval` for those pages. Only send code you trust.
- Chrome shows a "debugging this browser" banner while a `debugger`-based command
  (trusted clicks, key presses, CDP eval) is attached. That is expected. The
  managed launcher profile suppresses the banner with
  `--silent-debugger-extension-api` so it cannot shift page geometry; a
  manually loaded extension will still show it.
- Chrome will not run the extension on `chrome://` pages or the Web Store;
  navigate to a regular URL first.
