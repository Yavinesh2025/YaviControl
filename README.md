# Chrome MCP Server for Claude Code and Codex: YaviControl

YaviControl is an **MCP server and Chrome extension** that lets Claude Code, Codex and other AI agents use
**the Chrome you are already signed in to**. Your agent works in your real tabs, with your logins, instead of
starting in an empty browser.

[Install](#install) · [Example prompts](#example-prompts) · [Tools](#tools) · [How it compares](#how-it-compares) · [Security](#security) · [Troubleshooting](#troubleshooting)

![YaviControl adds and submits a RM 48 taxi expense in a tab that was already open and signed in](https://raw.githubusercontent.com/Yavinesh2025/YaviControl/main/docs/media/yavicontrol-demo.gif)

*A scripted run of real YaviControl commands on a local demo page.*

- **Uses your logins.** Your agent can read a dashboard behind single sign-on, sort your inbox, or fill in a form
  on a site you signed in to months ago.
- **Runs on your computer.** The bridge only listens on `127.0.0.1`. YaviControl has no cloud service, account or
  tracking.
- **Works in the background.** Clicks and typing work while Chrome is minimised. A page that hangs is stopped after
  a time limit, so it cannot block your agent.
- **One browser for all your agents.** Claude Code, Codex and your own scripts can share the same Chrome.

## Install

You need [Google Chrome](https://www.google.com/chrome/) 116 or newer and [Node.js](https://nodejs.org/) 18 or newer.
YaviControl is tested on Windows 11. The code also covers macOS and Linux, but that is untested so far, and reports
are welcome.

### 1. Connect your agent

**Claude Code**

```bash
claude mcp add --scope user yavicontrol -- npx -y yavicontrol
```

**Codex**

```bash
codex mcp add yavicontrol -- npx -y yavicontrol
```

**Claude Desktop, Cursor and other MCP clients**

```json
{
  "mcpServers": {
    "yavicontrol": {
      "command": "npx",
      "args": ["-y", "yavicontrol"]
    }
  }
}
```

### 2. Choose which Chrome it uses

**Your everyday Chrome, with your logins.** Read [Security](#security) first, because an agent in this Chrome can act
as you on every site you are signed in to.

1. Download `yavicontrol-extension-1.0.4.zip` from the
   [latest release](https://github.com/Yavinesh2025/YaviControl/releases/latest) and unzip it to a folder you will keep.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Choose **Load unpacked** and select that folder.

The toolbar icon shows a green **ON** badge when it is connected.

**A separate Chrome profile.** There is nothing to set up. If no extension is connected when your agent needs a
browser, YaviControl opens Chrome with its own profile. It starts with no logins, and sites you sign in to there stay
signed in.

### 3. Try it

Restart your agent and ask:

> List my open Chrome tabs.

If that does not work, this command shows which part is not connected:

```bash
npx -y -p yavicontrol yavi doctor
```

## Example prompts

> In my open Gmail tab, find the unread emails that need a reply today and draft the replies. Do not send anything.

> Open my analytics dashboard, compare this week with last week, and tell me what changed most.

> Fill in the supplier form in this tab with the details below, then stop before Submit so I can check it.

> Go through my open tabs and tell me which ones I can close.

## Tools

| Tool | What it does |
| --- | --- |
| `browser_list_tabs`, `browser_switch_tab` | See every open tab and switch to one |
| `browser_navigate`, `browser_back`, `browser_forward` | Open a page and move through its history |
| `browser_get_content` | Read a page's title, address and visible text, or its HTML |
| `browser_screenshot` | Capture the page. One image pixel is one click position, so display scaling does not throw clicks off |
| `browser_click` | Click with real mouse input, by CSS selector or position |
| `browser_type`, `browser_press_key` | Type into fields and rich text editors, and press keys |
| `browser_scroll`, `browser_wait_for` | Scroll the page or a panel, and wait for something to appear |
| `browser_evaluate` | Run JavaScript in the page and return the result |

Tools use the active tab unless your agent passes a `tabId`. Selectors also find elements inside shadow DOM.

The [YaviControl page on Glama](https://glama.ai/mcp/servers/Yavinesh2025/YaviControl) shows each tool's full
description and a quality rating.

[![YaviControl MCP server on Glama](https://glama.ai/mcp/servers/Yavinesh2025/YaviControl/badges/score.svg)](https://glama.ai/mcp/servers/Yavinesh2025/YaviControl)

## How it compares

Several tools can connect an AI agent to a signed-in Chrome. They differ in what they open by default and what you
need to set up. Checked on 23 December 2026.

| Tool | Opens by default | To use your signed-in Chrome | Licence |
| --- | --- | --- | --- |
| **YaviControl** | Your Chrome if the extension is loaded, otherwise its own saved profile | Load the extension once | MIT |
| [Playwright MCP](https://github.com/microsoft/playwright-mcp#user-profile) | Its own saved profile | Install its extension and start it with `--extension` | Apache-2.0 |
| [Chrome DevTools MCP](https://github.com/ChromeDevTools/chrome-devtools-mcp/blob/main/docs/configuration.md) | A new Chrome with a dedicated profile | Start it with `--autoConnect` on Chrome 144 or newer | BSD-3-Clause |
| [Browser MCP](https://github.com/BrowserMCP/mcp) | Your Chrome | Install its extension | Apache-2.0 |
| [mcp-chrome](https://github.com/hangwin/mcp-chrome) | Your Chrome | Load its extension | MIT |
| [Claude in Chrome](https://code.claude.com/docs/en/chrome) | Your Chrome | Install its extension, with a paid Claude plan | Anthropic's terms |

Choose Playwright MCP or Chrome DevTools MCP for automated tests, performance traces and a clean browser that behaves
the same every time. Choose YaviControl if you want Claude Code, Codex and your own scripts to share the Chrome you
already use.

## Security

YaviControl gives an AI agent real control of a browser. Decide where you want that before you connect it.

- **In your everyday Chrome, the agent can act as you** on every site you are signed in to. It can read your mail,
  send messages and spend money. Use the separate profile if you do not want that, and ask the agent to stop before it
  sends, buys or deletes anything.
- **What the agent reads goes to its AI provider.** YaviControl sends nothing anywhere itself, but page text and
  screenshots become part of your conversation with the agent.
- **Web pages can try to mislead the agent.** Text on a page may be written as instructions for it. Keep your agent's
  approval prompts on when it visits sites you do not trust.
- **Any program on your computer can use the bridge.** The bridge refuses other computers, only accepts JSON requests,
  rejects requests sent by web pages, and only lets Chrome extensions connect as a browser. It does not check which
  local program is calling, so only run software you trust.
- **The extension asks for broad permissions on purpose,** including all sites, cookies, history, downloads and the
  debugger. `browser_evaluate`, `scripting.execute` and `debugger.eval` run JavaScript in the page.
- **Chrome shows a "started debugging this browser" bar** while YaviControl is in use. That is expected.
- **It is not in the Chrome Web Store,** because the store does not allow extensions to run code that comes from
  outside. That is why you load it unpacked.

## Settings

Set these as environment variables for the MCP server.

| Setting | What it does |
| --- | --- |
| `YAVICONTROL_AUTOLAUNCH=0` | Never open the separate Chrome profile. Use this if you only want your everyday Chrome |
| `YAVICONTROL_SESSION_ID` | Choose one Chrome when several are connected. `npx -y -p yavicontrol yavi doctor` lists them |
| `YAVICONTROL_PORT` | Use a port other than 32177 with your everyday Chrome. Save the same port in the extension's popup |
| `CHROME_PATH` | Where Chrome is, if YaviControl cannot find it |

In Claude Code, add a setting like this:

```bash
claude mcp add --env YAVICONTROL_AUTOLAUNCH=0 --scope user yavicontrol -- npx -y yavicontrol
```

## How it works

```text
Claude Code, Codex ──MCP (stdio)──▶ mcp/server.js ──HTTP──┐
                                                          ├──▶ bridge/server.js ──WebSocket──▶ extension ──▶ your tabs
Command line, your scripts ──HTTP─────────────────────────┘
```

- **Real input.** Clicks, key presses and wheel scrolls go through the Chrome DevTools Protocol, so pages treat them
  like your own mouse and keyboard. They work where scripted clicks are ignored, such as embedded payment fields.
- **Clicks that land.** A click waits until its target has stopped moving, so it does not miss on a page that is still
  scrolling.
- **Hidden windows.** Chrome stops drawing a window that is minimised or fully covered. Clicks and typing still work
  there. Chrome ignores real clicks and keys on a page it has never drawn, so a page that was opened out of sight is
  drawn once first, without showing the window. `browser_screenshot`, and `browser_scroll` with `trusted: true`,
  need a drawn page, so they bring Chrome to the front. The lower-level calls that need one
  (`Page.captureScreenshot`, a `mouseWheel` event and `tabs.captureVisibleTab`) leave the window where it is. On a
  page that is not on screen they are stopped after a few seconds, and the reply says why.
- **Time limits.** Commands run one at a time. Quick actions such as clicks and screenshots, also lower-level ones,
  are stopped after 20 seconds, and everything else just under the caller's own timeout (45 seconds by default). The
  next command then runs.
- **Pop-up boxes.** When a click opens an alert, confirm or prompt box, the reply says so. Answer it with
  `browser_press_key`: Enter accepts, Escape cancels.
- **Reconnects by itself.** The extension reconnects when Chrome starts, the computer wakes up or the bridge restarts.
  **Reconnect** in its popup does the same and drops a stuck command.

## Use it from the terminal or your own scripts

```bash
git clone https://github.com/Yavinesh2025/YaviControl.git
cd YaviControl
npm install
npm start      # starts the bridge, unless an agent already has
```

Then, in a second terminal:

```bash
node tools/yavi.js doctor
node tools/yavi.js open https://example.com
node tools/yavi.js command browser_click '{"selector":"#submit"}'
node tools/yavi.js command tabs.query '{"active":true,"currentWindow":true}'
node tools/yavi.js eval active "document.title"
node tools/yavi.js cdp 123 Runtime.evaluate '{"expression":"location.href","returnByValue":true}'
node tools/yavi.js screenshot active screenshot.png
```

`node tools/yavi.js commands` prints every command. Besides the `browser_*` tools there are lower-level ones:

- `tabs.*` and `windows.*` for navigation and window control
- `scripting.execute`, `input.click` and `input.type`
- `debugger.*` for the raw Chrome DevTools Protocol
- `cookies.getAll`, `history.search`, `downloads.download` and `storage.*`
- `chrome.call` for any other Chrome extension API, by path

### HTTP API

Send `POST http://127.0.0.1:32177/command` with `Content-Type: application/json`:

```json
{ "command": "tabs.query", "params": { "active": true, "currentWindow": true } }
```

```json
{ "id": "cmd-...", "type": "response", "ok": true, "result": [] }
```

If more than one Chrome is connected, `GET /health` lists each `extension.sessions[].sessionId`. Pass that `sessionId`
in the request so a command cannot reach the wrong one.

### Open the separate profile yourself

```bash
node tools/launch-chrome.js
```

On Windows you can double-click `start-yavichrome.cmd` instead. The profile is kept in
`%LOCALAPPDATA%\YaviControl\ChromeProfile`, or `~/.yavicontrol/ChromeProfile` on other systems.

## Troubleshooting

Start with `npx -y -p yavicontrol yavi doctor`, or `node tools/yavi.js doctor` in a cloned copy.

| Problem | What to do |
| --- | --- |
| The bridge is not reachable | Restart your agent, or run `node bridge/server.js` in a cloned copy. |
| The bridge runs but Chrome is not connected | Check that the extension is turned on in `chrome://extensions`, then choose **Reconnect** in its popup. |
| The extension keeps reconnecting | Restart the bridge so that it runs the same version as the extension. |
| More than one Chrome is connected | Run `doctor`, then set `YAVICONTROL_SESSION_ID` to the one you want. |
| The port is already in use | Use the bridge that is running, or set `YAVICONTROL_PORT` and save the same port in the popup. |
| "did not finish within N seconds" | The page was busy or showing a pop-up box. Look at the tab, then try again. |
| "could not be brought to the front" | Unlock the screen or show the Chrome window, then try again. |
| "Chrome is not drawing this page" | The tab is in the background, or its window is minimised, covered or behind a locked screen. Do what the reply says, then try again. |
| "Chrome has not drawn this page yet" | The page was opened while Chrome was hidden, and Chrome could not draw it. Show the Chrome window, then try again. |
| `browser_evaluate` is blocked on a site | The site's security policy blocks it. Use `debugger.eval` there. |
| A `chrome://` page does not respond | Chrome blocks extensions on its own pages and in the Web Store. Go to a normal page first. |
| PowerShell says `unknown option '-y'` | Put the two dashes in quotes: `'--'`. |
| The popup stops responding after an update | Close it and open it again. |

If a problem stays, [open an issue](https://github.com/Yavinesh2025/YaviControl/issues/new) with your operating system,
Chrome version and agent. Leave out private addresses and page content.

## Development

```bash
npm install
npm run check          # static checks, regression tests and an isolated bridge test
npm run test:package   # builds the npm package, installs it and starts it
node tools/launch-chrome.js --temp-profile --exit-after-verify   # full test in a temporary Chrome profile
```

To use your own copy, point your agent at it:

```bash
claude mcp add --scope user yavicontrol -- node "/path/to/YaviControl/mcp/server.js"
```

The extension ID is always `kjgcjhjkedeiliffkaajbmbaenifdcna`. Chrome derives it from the public key in
`extension/manifest.json`, so it stays the same on every computer and in every folder, and `npm run validate` checks
that the two still match. The private key is only needed to sign a `.crx` file and is not in this repository.

## Licence

YaviControl is available under the [MIT Licence](LICENSE). It is an independent project and is not affiliated with
Anthropic, OpenAI or Google.
