# YaviControl Installer — Design

**Date:** 2026-08-04
**Status:** Approved for planning
**Scope:** Windows 11. macOS and Linux are separate specs, not flags on this one.

## Problem

YaviControl today requires a terminal: install Node 18+, `npm install` inside
`mcp/`, keep `node bridge/server.js` alive, load an unpacked extension through
`chrome://extensions`, and hand-edit `~/.claude.json` to register the MCP
server. That restricts the audience to people who are comfortable doing all
five, which is a much smaller group than the people who would benefit from the
tool.

The installer should reduce this to: download one `.exe`, run it, use it.

## Goals

1. No Node.js prerequisite on the target machine.
2. Bridge starts automatically at logon and stays running.
3. Extension reaches Chrome without the user visiting `chrome://extensions`.
4. MCP server registered with Claude Code automatically.
5. Clean, complete uninstall.

## Non-goals

- Cross-platform support (see Scope).
- A settings GUI. The extension popup already exposes bridge URL and
  reconnection state; duplicating it in a second surface adds maintenance for
  no new capability.
- Self-update of the installer. The *extension* auto-updates via the policy
  update manifest; the app itself can ship a new installer.
- Bundling Chrome. Chrome is a prerequisite, detected and reported.

## Architecture

Runtime data flow is unchanged from the current project:

```
Claude Code ─stdio(MCP)─▶ yavicontrol.exe mcp ─HTTP─┐
                                                     ├─▶ yavicontrol.exe bridge ─WS─▶ extension ─▶ Chrome
Codex / CLI ─HTTP POST───────────────────────────────┘
```

The installer changes only how those pieces reach disk and get started.

### Components

| Component | Choice | Rationale |
| --- | --- | --- |
| Runtime | Node 24 SEA, one `yavicontrol.exe` | Removes the Node prerequisite. Subcommands dispatch on `argv[2]`: `bridge`, `mcp`, `doctor`, `cli`. |
| Bundler | esbuild, ESM → CJS | SEA requires a single CommonJS entry point. `mcp/` is ESM and pulls 173 MB of `node_modules`; tree-shaking reduces this to ~1–2 MB. |
| Installer | Inno Setup | Free, mature, single-exe output, genuine uninstaller, handles elevation and registry writes. |
| Autostart | `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` | Per-user, needs no admin, nothing left running as a service. |
| Extension delivery | Signed `.crx` + Chrome `ExtensionSettings` policy | Installs into every Chrome profile with no user interaction. |

### Rejected alternatives

**Tray icon.** Requires a native module, and native modules interact badly with
SEA packaging. The extension popup already shows live connection state with a
green **ON** badge, which is where users look. Dropped for a large complexity
saving and negligible capability loss.

**`installation_mode: force_installed`.** Installs identically but prevents the
user disabling or removing the extension. Appropriate for managed fleets,
hostile for software someone chose to install. Use `normal_installed`.

**Electron/Tauri GUI.** Larger download, more surface, and it does not solve the
extension-install problem — it only presents it more attractively. Revisit if a
commercial version is pursued.

## Extension installation

Primary path (B):

1. Pack `extension/` into a `.crx` signed with the existing private key, so the
   ID stays `kjgcjhjkedeiliffkaajbmbaenifdcna`.
2. Publish `.crx` and `update.xml` to GitHub Releases.
3. Installer, elevated, writes:
   `HKLM\SOFTWARE\Policies\Google\Chrome\ExtensionSettings\<extension-id>`
   with `installation_mode: "normal_installed"` and the `update_url`.
4. Chrome installs it into every profile on next launch.

Hosting the update manifest also delivers extension auto-updates: publish a new
`.crx`, bump `update.xml`, and Chrome pulls it within hours without the
installer being re-run.

Fallback path (A), triggered when elevation is declined, the policy write
fails, or Chrome ignores the policy:

1. Extract `extension/` to the install directory.
2. Open `chrome://extensions`.
3. Display the three-step Load unpacked instruction.

The fallback is what makes the unverified policy path safe to depend on. In the
worst case the product is path A plus one registry write that achieved nothing.

## MCP registration

Insert a `yavicontrol` entry into `mcpServers` in `~/.claude.json`, pointing at
`yavicontrol.exe mcp`.

This must **merge, never overwrite**. Users commonly have many MCP servers
configured, and replacing that file would destroy unrelated configuration. It is
the highest-risk operation in the installer.

- Read and parse the existing file.
- Insert exactly one key.
- Write atomically: temp file, then rename.
- If the file exists but does not parse, copy it to `.claude.json.bak`, skip
  this step, and report it. Never guess at repair.

## Error handling

| Condition | Behaviour |
| --- | --- |
| Port 32177 already in use | Detect during install and offer an alternate. The bridge reads `YAVICONTROL_PORT`; the extension stores its own WebSocket URL in `chrome.storage`. There is currently no shared config, so the installer must set the env var for the autostart entry **and** the popup URL must be updated by hand. Closing that gap — a single config file both sides read — is a prerequisite task, not an installer detail. |
| Chrome not installed | Warn and continue; the user may install Chrome later. |
| Elevation declined | Fall back to path A without failing the install. |
| Policy written, Chrome ignores it | Final step runs `doctor` and reports the real state rather than claiming success. |
| `~/.claude.json` malformed | Back up, skip, report. |
| Uninstall | Remove Run key, remove policy key, stop the bridge, delete install directory. Leave `%LOCALAPPDATA%\YaviControl\ChromeProfile` and prompt separately — it may hold user sessions. |

## Build

```
npm run build:installer
  ├─ esbuild  → dist/yavicontrol.bundle.cjs
  ├─ node --experimental-sea-config → dist/yavicontrol.exe
  ├─ chrome --pack-extension → dist/yavicontrol.crx
  ├─ generate update.xml from extension/manifest.json version
     (--pack-extension emits only .crx and .pem; the update manifest
      is authored by the build, not by Chrome)
  └─ iscc installer.iss → dist/YaviControl-Setup.exe
```

`tools/validate.js` gains two checks: the SEA config resolves, and the version
in `update.xml` matches `extension/manifest.json`.

## Testing

- Existing `validate.js`, `test.js`, `smoke.js` continue to pass.
- Installer smoke test on a clean Windows user account: install, confirm
  `doctor` reports `[READY]`, confirm the extension appears in a fresh Chrome
  profile, uninstall, confirm no leftovers.
- MCP merge test with a populated `~/.claude.json` fixture asserting unrelated
  servers survive untouched.

## Risks

1. **Policy-based extension install requires administrator rights. Confirmed
   2026-08-04.** An earlier draft of this spec assumed `HKCU` would allow a
   per-user, non-elevated policy write. It does not. Windows grants the logged-in
   user only `ReadKey` on `HKCU\SOFTWARE\Policies`; `FullControl` is reserved to
   `BUILTIN\Administrators` and `NT AUTHORITY\SYSTEM`. This is deliberate — it
   prevents a non-admin from self-applying policy — and it applies identically to
   `HKCU` and `HKLM`. A control write to a plain `HKCU\SOFTWARE` key succeeded,
   confirming the restriction is specific to the `Policies` subtree.

   Consequence: the installer must request elevation to use path B. One UAC
   prompt at install time is unremarkable for a Windows installer, so path B
   remains viable — but "no admin required" is not achievable alongside
   automatic extension installation. The two are mutually exclusive.

2. **Chrome 151 honours the policy but did not download the CRX over plain
   HTTP. Partial result, 2026-08-04.**

   Observed with the policy written to
   `HKCU\SOFTWARE\Policies\Google\Chrome\ExtensionSettings\<id>`,
   `installation_mode = normal_installed`, `update_url` pointing at a localhost
   HTTP server, and a fresh `--user-data-dir` profile:

   | Signal | Result |
   | --- | --- |
   | Chrome requested `update.xml` | **Yes** — once, at profile launch |
   | Chrome requested the `.crx` | **No** |
   | Extension in profile `Extensions/` | No — only Chrome's three components |
   | Extension ID in profile `Preferences` | Absent |

   The manifest fetch is the important half: it proves Chrome read the policy,
   accepted the `ExtensionSettings` shape, and acted on it. The mechanism is not
   blocked at the policy layer.

   **Probable cause of the CRX failure — not proven — is the plain-HTTP
   `codebase` URL.** Chrome requires secure transport for extension payloads.
   The spike used `http://127.0.0.1:32999` for convenience, which is not the
   production configuration.

   **This means the spike does not invalidate path B.** Production serves
   `update.xml` and the `.crx` from GitHub Releases over HTTPS — the exact
   condition the spike failed to reproduce. The remaining verification is to
   publish a pre-release and repoint the policy at the HTTPS URL. Until that is
   done, treat path B as promising but unconfirmed, and keep the path A fallback
   wired.
2. **SmartScreen.** An unsigned installer triggers "Windows protected your PC",
   which non-technical users reasonably read as a malware warning.
   **Decided 2026-08-04: ship unsigned.** No certificate will be purchased for
   the first release. Accepted consequence: a share of prospective users will
   abandon the install at that warning, and the true figure is unmeasurable
   because they never reach any telemetry. Mitigations below.
3. **SEA plus ESM bundling** is the fiddliest engineering here. The MCP SDK may
   need shims for dynamic imports or `import.meta`.

## Shipping unsigned — mitigations

Free measures that reduce the damage, in descending order of value:

1. **Document the bypass where people download.** A screenshot of the
   SmartScreen dialog with "More info → Run anyway" circled, in the README and
   on the release page. Users who are warned in advance proceed; users
   surprised by it do not.
2. **Publish SHA-256 checksums** for every release artifact, so the cautious
   can verify what they downloaded is what you built.
3. **Prefer GitHub Releases as the only download source.** A `github.com` URL
   carries more credibility than a personal domain, and the release page shows
   the commit the build came from.
4. **Let reputation accrue.** SmartScreen's warning softens as an unchanged
   binary is downloaded and run without incident. Re-signing or renaming the
   executable each release resets that progress, so keep the filename stable.

Deliberately not doing: instructing users to disable SmartScreen, or to add an
antivirus exclusion. Teaching people to switch off security warnings to run
software from a stranger is bad advice regardless of whether this particular
binary is safe.

## Open decisions

None. Code signing resolved 2026-08-04 (ship unsigned).

Worth revisiting later: Azure Trusted Signing is roughly $10/month for
individuals rather than the $200–400/year of a traditional certificate, if the
SmartScreen friction proves costly enough to matter.
