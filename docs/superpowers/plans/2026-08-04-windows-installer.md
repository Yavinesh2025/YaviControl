# YaviControl Windows Installer Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship a single `YaviControl-Setup.exe` that installs and configures YaviControl on Windows with no terminal use and no Node.js prerequisite.

**Architecture:** esbuild bundles the ESM MCP server and the CommonJS bridge/CLI into one CommonJS file; Node 24's Single Executable Application feature turns that into `yavicontrol.exe` with subcommand dispatch; Inno Setup wraps it with a Start Menu entry, a per-user autostart key, automatic Claude Code MCP registration, and Chrome extension delivery via an `ExtensionSettings` policy pointing at a GitHub-hosted update manifest.

**Tech Stack:** Node 24 SEA, esbuild, Inno Setup 6, PowerShell, Chrome enterprise policy, GitHub Releases.

## Global Constraints

- **Platform:** Windows 11. macOS and Linux are out of scope for this plan.
- **Node:** 24.x. `node --version` must report v24 or later to build.
- **Chrome:** 116 minimum (matches `extension/manifest.json` `minimum_chrome_version`); the policy path is being verified against 151.
- **Extension ID:** `kjgcjhjkedeiliffkaajbmbaenifdcna` — pinned by the `key` field in `extension/manifest.json`. Never regenerate the keypair; a new key means a new ID and breaks every existing install.
- **Signing:** ship unsigned. Do not add code-signing steps.
- **Dependencies:** `bridge/`, `tools/` stay dependency-free. Only `mcp/` may have runtime dependencies. esbuild is a **dev** dependency only.
- **Test style:** follow the existing hand-rolled pattern — `tools/validate.js` for static assertions, `tools/test.js` for regression checks returning a named-checks object. Do not introduce Jest, Vitest, or any test framework.
- **Licence:** MIT. New files need no licence header.
- **Commits:** one per task, conventional-commit prefix.

---

### Task 1: Verify the Chrome ExtensionSettings policy path

This is a spike. Its deliverable is a **decision recorded in the spec**, not shipped code. Every later task that touches extension delivery depends on the outcome.

**Files:**
- Modify: `docs/superpowers/specs/2026-08-04-installer-design.md`
- Scratch (not committed): the spike rig already staged in the session scratchpad

**Interfaces:**
- Consumes: nothing
- Produces: a boolean answer — `POLICY_WORKS` or `POLICY_BLOCKED` — consumed by Task 6

- [ ] **Step 1: Confirm the spike rig is serving**

```bash
curl -s -m 5 http://127.0.0.1:32999/update.xml
curl -s -m 5 -o /dev/null -w "%{http_code} %{size_download}\n" http://127.0.0.1:32999/extension.crx
```

Expected: the XML body, then `200 27952`. If the host is down, restart it:

```bash
node "<scratchpad>/spike/serve.js" &
```

- [ ] **Step 2: Write the policy (human operator, ELEVATED shell)**

Two separate obstacles, both real:

1. Claude Code's permission classifier blocks registry writes under `Policies`.
2. Windows grants the logged-in user only `ReadKey` on `HKCU\SOFTWARE\Policies` — `FullControl` belongs to Administrators and SYSTEM. Verified 2026-08-04 by reading the ACL; a control write to a plain `HKCU\SOFTWARE` key succeeded, so the restriction is specific to `Policies`.

So this must be run from an **Administrator PowerShell**:

```
powershell -ExecutionPolicy Bypass -File "<scratchpad>\spike\set-policy.ps1"
```

Expected output: `SUCCESS - policy written and verified at HKCU:\...` followed by the two values. The script checks for elevation up front, uses `$ErrorActionPreference = "Stop"`, and reads the values back before claiming success — an earlier version reported success while failing, which is why the read-back exists.

- [ ] **Step 3: Launch a throwaway-profile Chrome**

Do **not** restart the operator's working Chrome. A separate profile still picks up HKCU policy.

```bash
"/c/Program Files/Google/Chrome/Application/chrome.exe" \
  --user-data-dir="<scratchpad>/spike/chrome-profile" \
  --no-first-run --no-default-browser-check \
  "chrome://policy" &
```

- [ ] **Step 4: Read the evidence**

Two independent signals, and they must agree:

```bash
tail -20 "<scratchpad>/spike/serve.log"
```

- Chrome requested `/update.xml` → the policy was **read**.
- Chrome then requested `/extension.crx` → the policy was **accepted** and it tried to install.
- Neither → the policy was ignored entirely.

Then confirm on the Chrome side by checking `chrome://policy` (should list `ExtensionSettings` with status OK) and `chrome://extensions` in that profile.

- [ ] **Step 5: Remove the policy**

```
powershell -ExecutionPolicy Bypass -File "<scratchpad>\spike\remove-policy.ps1"
```

Then close the throwaway Chrome and delete `<scratchpad>/spike/chrome-profile`.

- [ ] **Step 6: Record the outcome in the spec**

Replace risk item 1 in `docs/superpowers/specs/2026-08-04-installer-design.md` with what actually happened. State plainly which of the three signals were observed. If it failed, say at which stage and with what Chrome-side error — "Chrome fetched update.xml then rejected the CRX" and "Chrome never fetched anything" demand different fixes.

- [ ] **Step 7: Commit**

```bash
git add docs/superpowers/specs/2026-08-04-installer-design.md
git commit -m "docs: record Chrome 151 policy spike result"
```

---

### Task 2: Bundle the MCP server with esbuild

`mcp/server.js` is ESM and pulls 173 MB of `node_modules`. SEA needs one CommonJS file.

**Files:**
- Create: `build/bundle.js`
- Modify: `package.json` (add `devDependencies.esbuild`, add `build:bundle` script)
- Test: `tools/test-build.js` (create)

**Interfaces:**
- Consumes: nothing
- Produces: `dist/yavicontrol.bundle.cjs`, a CommonJS file whose entry dispatches on `process.argv[2]`. Task 3 feeds this to SEA.

- [ ] **Step 1: Install esbuild as a dev dependency**

```bash
npm install --save-dev esbuild
```

- [ ] **Step 2: Write the failing test**

Create `tools/test-build.js`:

```javascript
#!/usr/bin/env node
// Verifies the esbuild bundle exists, is CommonJS, and carries the MCP SDK.
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const bundlePath = path.join(root, "dist", "yavicontrol.bundle.cjs");
const checks = {};

checks.bundleExists = fs.existsSync(bundlePath);
if (!checks.bundleExists) {
  console.log(JSON.stringify({ ok: false, checks }, null, 2));
  process.exit(1);
}

const source = fs.readFileSync(bundlePath, "utf8");
checks.isCommonJs = !source.includes("import.meta") && !/^\s*import\s+/m.test(source);
checks.hasMcpSdk = source.includes("modelcontextprotocol") || source.includes("StdioServerTransport");
checks.hasBridge = source.includes("YAVICONTROL_PORT");
checks.underTenMB = fs.statSync(bundlePath).size < 10 * 1024 * 1024;

const ok = Object.values(checks).every(Boolean);
console.log(JSON.stringify({ ok, checks }, null, 2));
process.exit(ok ? 0 : 1);
```

- [ ] **Step 3: Run it to verify it fails**

Run: `node tools/test-build.js`
Expected: FAIL, `bundleExists: false`, exit code 1.

- [ ] **Step 4: Write the unified entry point**

Create `build/entry.js`:

```javascript
// Single entry for the SEA build. Dispatches on argv[2] because a SEA
// executable has exactly one entry point.
const sub = process.argv[2];

async function main() {
  switch (sub) {
    case "bridge":
      require("../bridge/server.js");
      break;
    case "mcp":
      await import("../mcp/server.js");
      break;
    case "doctor":
      process.argv[2] = "doctor";
      require("../tools/yavi.js");
      break;
    case "cli":
      process.argv.splice(2, 1);
      require("../tools/yavi.js");
      break;
    default:
      console.log("Usage: yavicontrol <bridge|mcp|doctor|cli> [args]");
      process.exit(sub ? 1 : 0);
  }
}

main().catch((error) => {
  console.error(error.stack || String(error));
  process.exit(1);
});
```

- [ ] **Step 5: Write the bundler**

Create `build/bundle.js`:

```javascript
// Bundles the ESM MCP server and CommonJS bridge/CLI into one CJS file
// suitable for Node's Single Executable Application format.
const esbuild = require("esbuild");
const path = require("node:path");

const root = path.resolve(__dirname, "..");

esbuild.build({
  entryPoints: [path.join(root, "build", "entry.js")],
  bundle: true,
  platform: "node",
  target: "node24",
  format: "cjs",
  outfile: path.join(root, "dist", "yavicontrol.bundle.cjs"),
  // SEA has no filesystem-relative __dirname; keep these external so Node
  // resolves them from its own builtin registry at runtime.
  external: ["node:*"],
  logLevel: "info"
}).then(() => {
  console.log("bundled -> dist/yavicontrol.bundle.cjs");
}).catch((error) => {
  console.error(error);
  process.exit(1);
});
```

- [ ] **Step 6: Add the npm script**

In `package.json`, add to `scripts`:

```json
"build:bundle": "node build/bundle.js",
"test:build": "node tools/test-build.js"
```

- [ ] **Step 7: Build and verify the test passes**

```bash
npm run build:bundle
node tools/test-build.js
```

Expected: `{ "ok": true, ... }` with every check true.

If `isCommonJs` fails, esbuild left an ESM artefact — check that `format: "cjs"` is set and no dependency forces `import.meta`. If the MCP SDK uses `import.meta.url`, add an esbuild `define` mapping it to a CJS equivalent.

- [ ] **Step 8: Ignore build output**

Add to `.gitignore`:

```
# Build output
dist/
```

- [ ] **Step 9: Commit**

```bash
git add build/ tools/test-build.js package.json package-lock.json .gitignore
git commit -m "build: bundle MCP server and bridge into one CJS file"
```

---

### Task 3: Produce yavicontrol.exe via Node SEA

**Files:**
- Create: `build/sea-config.json`
- Create: `build/make-exe.js`
- Modify: `package.json` (add `build:exe` script)
- Modify: `tools/test-build.js` (extend with exe checks)

**Interfaces:**
- Consumes: `dist/yavicontrol.bundle.cjs` from Task 2
- Produces: `dist/yavicontrol.exe`, invoked as `yavicontrol.exe bridge`, `yavicontrol.exe mcp`, `yavicontrol.exe doctor`. Task 6 installs this file.

- [ ] **Step 1: Write the failing test**

Append to `tools/test-build.js`, before the `const ok =` line:

```javascript
const exePath = path.join(root, "dist", "yavicontrol.exe");
checks.exeExists = fs.existsSync(exePath);
if (checks.exeExists) {
  const { spawnSync } = require("node:child_process");
  const usage = spawnSync(exePath, [], { encoding: "utf8", windowsHide: true });
  checks.exePrintsUsage = usage.stdout.includes("Usage: yavicontrol");
  const doctor = spawnSync(exePath, ["doctor"], { encoding: "utf8", windowsHide: true, timeout: 20000 });
  // doctor exits non-zero when nothing is connected; we only assert it ran.
  checks.exeRunsDoctor = (doctor.stdout + doctor.stderr).length > 0;
} else {
  checks.exePrintsUsage = false;
  checks.exeRunsDoctor = false;
}
```

- [ ] **Step 2: Run it to verify it fails**

Run: `node tools/test-build.js`
Expected: FAIL with `exeExists: false`.

- [ ] **Step 3: Write the SEA config**

Create `build/sea-config.json`:

```json
{
  "main": "dist/yavicontrol.bundle.cjs",
  "output": "dist/yavicontrol.blob",
  "disableExperimentalSEAWarning": true,
  "useSnapshot": false,
  "useCodeCache": true
}
```

- [ ] **Step 4: Write the exe builder**

Create `build/make-exe.js`:

```javascript
// Turns the bundle into a standalone .exe using Node's SEA support:
// copy the node binary, generate the blob, inject it with postject.
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const dist = path.join(root, "dist");
const exePath = path.join(dist, "yavicontrol.exe");

fs.mkdirSync(dist, { recursive: true });

console.log("generating SEA blob...");
execFileSync(process.execPath,
  ["--experimental-sea-config", path.join(root, "build", "sea-config.json")],
  { stdio: "inherit", cwd: root });

console.log("copying node binary...");
fs.copyFileSync(process.execPath, exePath);

console.log("injecting blob...");
execFileSync("npx", [
  "--yes", "postject", exePath, "NODE_SEA_BLOB",
  path.join(dist, "yavicontrol.blob"),
  "--sentinel-fuse", "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2"
], { stdio: "inherit", shell: true });

console.log("built ->", exePath);
```

- [ ] **Step 5: Add the npm script**

```json
"build:exe": "node build/bundle.js && node build/make-exe.js"
```

- [ ] **Step 6: Build and verify the test passes**

```bash
npm run build:exe
node tools/test-build.js
```

Expected: every check true.

If injection fails with a signature error, the copied `node.exe` retains Microsoft's signature — that is expected and harmless for an unsigned build. If postject refuses, pass `--overwrite`.

- [ ] **Step 7: Commit**

```bash
git add build/sea-config.json build/make-exe.js tools/test-build.js package.json
git commit -m "build: produce standalone yavicontrol.exe via Node SEA"
```

---

### Task 4: Generate the signed CRX and update manifest

**Files:**
- Create: `build/make-crx.js`
- Modify: `tools/validate.js` (assert `update.xml` version matches the manifest)
- Modify: `package.json` (add `build:crx`)

**Interfaces:**
- Consumes: `extension/manifest.json` (for `version`), a `.pem` path from the environment
- Produces: `dist/yavicontrol.crx` and `dist/update.xml`. Task 6 references the hosted URL of these.

- [ ] **Step 1: Write the failing test**

Add to `tools/validate.js`, immediately after the icon loop:

```javascript
// The update manifest advertises a version to Chrome. If it disagrees with
// the manifest, Chrome either re-downloads forever or never updates at all.
const updateXmlPath = path.join(root, "dist", "update.xml");
if (fs.existsSync(updateXmlPath)) {
  const updateXml = fs.readFileSync(updateXmlPath, "utf8");
  const advertised = /version=['"]([^'"]+)['"]/.exec(updateXml);
  assert(advertised, "dist/update.xml must advertise a version.");
  assert(advertised[1] === manifest.version,
    `dist/update.xml version ${advertised && advertised[1]} must match manifest version ${manifest.version}.`);
  assert(updateXml.includes(EXTENSION_ID),
    `dist/update.xml must reference appid ${EXTENSION_ID}.`);
}
```

- [ ] **Step 2: Run it to verify it passes trivially**

Run: `node tools/validate.js`
Expected: PASS — `dist/update.xml` does not exist yet, so the block is skipped. This guard is deliberate: `validate.js` must keep working for contributors who never build.

- [ ] **Step 3: Write the CRX builder**

Create `build/make-crx.js`:

```javascript
// Packs the extension into a signed .crx and writes the matching update.xml.
// The key is supplied by the environment so it never enters the repository.
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const dist = path.join(root, "dist");
const EXTENSION_ID = "kjgcjhjkedeiliffkaajbmbaenifdcna";

const keyPath = process.env.YAVICONTROL_KEY_PEM;
if (!keyPath || !fs.existsSync(keyPath)) {
  console.error("Set YAVICONTROL_KEY_PEM to the path of yavicontrol-key.pem.");
  process.exit(1);
}

const chrome = process.env.CHROME_EXE
  || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
if (!fs.existsSync(chrome)) {
  console.error(`Chrome not found at ${chrome}. Set CHROME_EXE.`);
  process.exit(1);
}

const manifest = JSON.parse(
  fs.readFileSync(path.join(root, "extension", "manifest.json"), "utf8"));

fs.mkdirSync(dist, { recursive: true });

// --pack-extension writes <dir>.crx next to the source directory, so pack a
// copy inside dist rather than polluting the repository root.
const staged = path.join(dist, "extension");
fs.rmSync(staged, { recursive: true, force: true });
fs.cpSync(path.join(root, "extension"), staged, { recursive: true });

execFileSync(chrome, [
  `--pack-extension=${staged}`,
  `--pack-extension-key=${keyPath}`,
  "--no-message-box"
], { stdio: "inherit" });

const packed = path.join(dist, "extension.crx");
const target = path.join(dist, "yavicontrol.crx");
fs.renameSync(packed, target);
fs.rmSync(staged, { recursive: true, force: true });

const base = process.env.YAVICONTROL_UPDATE_BASE
  || "https://github.com/Yavinesh2025/YaviControl/releases/latest/download";

fs.writeFileSync(path.join(dist, "update.xml"),
`<?xml version='1.0' encoding='UTF-8'?>
<gupdate xmlns='http://www.google.com/update2/response' protocol='2.0'>
  <app appid='${EXTENSION_ID}'>
    <updatecheck codebase='${base}/yavicontrol.crx' version='${manifest.version}' />
  </app>
</gupdate>
`);

console.log(`packed -> ${target}`);
console.log(`update.xml advertises version ${manifest.version}`);
```

- [ ] **Step 4: Add the npm script**

```json
"build:crx": "node build/make-crx.js"
```

- [ ] **Step 5: Build and verify**

```bash
YAVICONTROL_KEY_PEM="D:/Dropbox/Yavinesh/Ai-projects/YaviControl/yavicontrol-key.pem" npm run build:crx
node tools/validate.js
```

Expected: the CRX is written, and `validate.js` passes with the version assertion now active.

- [ ] **Step 6: Prove the version guard actually fires**

Temporarily edit `dist/update.xml` to `version='9.9.9'`, run `node tools/validate.js`, and confirm it FAILS with the mismatch message. Then rebuild to restore it. A guard never seen to fail is not known to work.

- [ ] **Step 7: Commit**

```bash
git add build/make-crx.js tools/validate.js package.json
git commit -m "build: pack signed CRX and generate matching update.xml"
```

---

### Task 5: Merge the MCP server into ~/.claude.json

The highest-risk code in this plan. Users have unrelated MCP servers configured; clobbering that file destroys their setup.

**Files:**
- Create: `build/register-mcp.js`
- Create: `tools/test-mcp-merge.js`

**Interfaces:**
- Consumes: an absolute path to `yavicontrol.exe`
- Produces: `registerMcp(claudeJsonPath, exePath)` returning `{ status, backupPath }` where `status` is `"added" | "updated" | "aborted-malformed"`. Task 6 calls this from the installer.

- [ ] **Step 1: Write the failing test**

Create `tools/test-mcp-merge.js`:

```javascript
#!/usr/bin/env node
// The merge must never destroy unrelated MCP servers, and must refuse to
// guess when the file does not parse.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { registerMcp } = require("../build/register-mcp.js");

const checks = {};
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yavi-mcp-"));
const exe = "C:\\Program Files\\YaviControl\\yavicontrol.exe";

// 1. Existing unrelated servers survive.
const populated = path.join(tmp, "populated.json");
fs.writeFileSync(populated, JSON.stringify({
  mcpServers: {
    playwright: { type: "stdio", command: "npx", args: ["playwright-mcp"] },
    sentry: { type: "stdio", command: "node", args: ["sentry.js"] }
  },
  someOtherTopLevelKey: { keepMe: true }
}, null, 2));

const added = registerMcp(populated, exe);
const after = JSON.parse(fs.readFileSync(populated, "utf8"));
checks.returnsAdded = added.status === "added";
checks.keepsPlaywright = after.mcpServers.playwright.command === "npx";
checks.keepsSentry = after.mcpServers.sentry.args[0] === "sentry.js";
checks.keepsUnrelatedTopLevel = after.someOtherTopLevelKey.keepMe === true;
checks.addsYaviControl = after.mcpServers.yavicontrol.command === exe;
checks.usesMcpSubcommand = after.mcpServers.yavicontrol.args[0] === "mcp";

// 2. Re-running updates rather than duplicating.
const again = registerMcp(populated, exe);
const afterTwice = JSON.parse(fs.readFileSync(populated, "utf8"));
checks.secondRunUpdates = again.status === "updated";
checks.noDuplicateServers = Object.keys(afterTwice.mcpServers).length === 3;

// 3. Missing file is created.
const fresh = path.join(tmp, "fresh.json");
registerMcp(fresh, exe);
checks.createsMissingFile = JSON.parse(fs.readFileSync(fresh, "utf8")).mcpServers.yavicontrol !== undefined;

// 4. Malformed file is backed up and left alone.
const broken = path.join(tmp, "broken.json");
fs.writeFileSync(broken, "{ this is not json");
const brokenResult = registerMcp(broken, exe);
checks.abortsOnMalformed = brokenResult.status === "aborted-malformed";
checks.leavesMalformedUntouched = fs.readFileSync(broken, "utf8") === "{ this is not json";
checks.backsUpMalformed = fs.existsSync(brokenResult.backupPath);

fs.rmSync(tmp, { recursive: true, force: true });

const ok = Object.values(checks).every(Boolean);
console.log(JSON.stringify({ ok, checks }, null, 2));
process.exit(ok ? 0 : 1);
```

- [ ] **Step 2: Run it to verify it fails**

Run: `node tools/test-mcp-merge.js`
Expected: FAIL — `Cannot find module '../build/register-mcp.js'`.

- [ ] **Step 3: Write the implementation**

Create `build/register-mcp.js`:

```javascript
// Adds a `yavicontrol` entry to the Claude Code MCP config. Merges into the
// existing file: users routinely have several MCP servers configured and
// overwriting that file would destroy unrelated setup.
const fs = require("node:fs");
const path = require("node:path");

function registerMcp(claudeJsonPath, exePath) {
  let config = { mcpServers: {} };
  let status = "added";

  if (fs.existsSync(claudeJsonPath)) {
    const raw = fs.readFileSync(claudeJsonPath, "utf8");
    try {
      config = JSON.parse(raw);
    } catch {
      // Never attempt repair — a malformed config is the user's to fix, and
      // guessing risks destroying working configuration.
      const backupPath = `${claudeJsonPath}.bak`;
      fs.writeFileSync(backupPath, raw);
      return { status: "aborted-malformed", backupPath };
    }
    if (config.mcpServers && config.mcpServers.yavicontrol) {
      status = "updated";
    }
  }

  if (!config.mcpServers || typeof config.mcpServers !== "object") {
    config.mcpServers = {};
  }

  config.mcpServers.yavicontrol = {
    type: "stdio",
    command: exePath,
    args: ["mcp"]
  };

  // Atomic write: a crash mid-write must not leave a truncated config.
  const tempPath = `${claudeJsonPath}.tmp`;
  fs.mkdirSync(path.dirname(claudeJsonPath), { recursive: true });
  fs.writeFileSync(tempPath, `${JSON.stringify(config, null, 2)}\n`);
  fs.renameSync(tempPath, claudeJsonPath);

  return { status, backupPath: null };
}

module.exports = { registerMcp };
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `node tools/test-mcp-merge.js`
Expected: `{ "ok": true, ... }` with all twelve checks true.

- [ ] **Step 5: Wire it into the exe**

In `build/entry.js`, add a case to the switch, before `default:`:

```javascript
    case "register-mcp": {
      const os = require("node:os");
      const { registerMcp } = require("./register-mcp.js");
      const target = process.argv[3]
        || require("node:path").join(os.homedir(), ".claude.json");
      const result = registerMcp(target, process.execPath);
      console.log(JSON.stringify(result));
      break;
    }
```

- [ ] **Step 6: Add to the aggregate test run**

In `package.json`, extend the `check` script:

```json
"check": "node tools/validate.js && node tools/test.js && node tools/test-mcp-merge.js && node tools/smoke.js"
```

- [ ] **Step 7: Commit**

```bash
git add build/register-mcp.js build/entry.js tools/test-mcp-merge.js package.json
git commit -m "feat: merge yavicontrol into Claude Code MCP config without clobbering"
```

---

### Task 6: Inno Setup installer

**Files:**
- Create: `installer/YaviControl.iss`
- Create: `installer/README.md`
- Modify: `package.json` (add `build:installer`)

**Interfaces:**
- Consumes: `dist/yavicontrol.exe` (Task 3), `dist/update.xml` URL (Task 4), `register-mcp` subcommand (Task 5), and the Task 1 verdict
- Produces: `dist/YaviControl-Setup.exe`

- [ ] **Step 1: Write the installer script**

Create `installer/YaviControl.iss`:

```pascal
; YaviControl installer.
;
; HAZARD: this installer elevates, and an elevated process resolves HKCU and
; {localappdata} against the *elevating* account. If the person running setup is
; themselves an administrator, UAC keeps the same profile and everything lands
; correctly. If a standard user elevates by typing a different account's
; credentials, the Run key, the policy, and the install directory all land in
; the administrator's profile instead — the install appears to succeed and then
; nothing works for the actual user.
;
; Task 7 must test this case explicitly on a standard user account. If it bites,
; the fix is to split the install: run unelevated for files, autostart and MCP
; registration, and shell out to a single elevated helper for the policy write
; only, passing the real user's SID.
#define AppName "YaviControl"
#define AppVersion "1.0.0"
#define ExtId "kjgcjhjkedeiliffkaajbmbaenifdcna"
#define UpdateUrl "https://github.com/Yavinesh2025/YaviControl/releases/latest/download/update.xml"

[Setup]
AppName={#AppName}
AppVersion={#AppVersion}
DefaultDirName={localappdata}\{#AppName}
DefaultGroupName={#AppName}
OutputDir=..\dist
OutputBaseFilename=YaviControl-Setup
; Path B writes under HKCU\SOFTWARE\Policies, which Windows restricts to
; Administrators even in the user's own hive. Elevation is unavoidable for the
; automatic extension install. Switch to `lowest` if shipping path A.
PrivilegesRequired=admin
ArchitecturesInstallIn64BitMode=x64compatible
UninstallDisplayIcon={app}\yavicontrol.exe
WizardStyle=modern

[Files]
Source: "..\dist\yavicontrol.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\extension\*";          DestDir: "{app}\extension"; Flags: ignoreversion recursesubdirs

[Icons]
Name: "{group}\YaviControl Doctor"; Filename: "{app}\yavicontrol.exe"; Parameters: "doctor"
Name: "{group}\Uninstall YaviControl"; Filename: "{uninstallexe}"

[Registry]
; Start the bridge at logon. HKCU, so no admin is needed.
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; \
  ValueType: string; ValueName: "YaviControl"; \
  ValueData: """{app}\yavicontrol.exe"" bridge"; Flags: uninsdeletevalue

; Ask Chrome to install the extension in every profile for this user.
; Removed on uninstall so no policy is left behind.
Root: HKCU; Subkey: "SOFTWARE\Policies\Google\Chrome\ExtensionSettings\{#ExtId}"; \
  ValueType: string; ValueName: "installation_mode"; ValueData: "normal_installed"; \
  Flags: uninsdeletekey
Root: HKCU; Subkey: "SOFTWARE\Policies\Google\Chrome\ExtensionSettings\{#ExtId}"; \
  ValueType: string; ValueName: "update_url"; ValueData: "{#UpdateUrl}"; \
  Flags: uninsdeletekey

[Run]
Filename: "{app}\yavicontrol.exe"; Parameters: "register-mcp"; \
  StatusMsg: "Registering with Claude Code..."; Flags: runhidden
Filename: "{app}\yavicontrol.exe"; Parameters: "bridge"; \
  Description: "Start YaviControl now"; Flags: postinstall nowait skipifsilent

[UninstallRun]
Filename: "taskkill.exe"; Parameters: "/f /im yavicontrol.exe"; Flags: runhidden; RunOnceId: "StopBridge"
```

- [ ] **Step 2: Apply the Task 1 verdict**

- If Task 1 recorded **POLICY_WORKS**: leave the `[Registry]` policy entries as written.
- If Task 1 recorded **POLICY_BLOCKED**: delete both `ExtensionSettings` entries and add a final page directing the user to `chrome://extensions`, pointing at `{app}\extension`:

```pascal
[Run]
Filename: "{cmd}"; Parameters: "/c start chrome chrome://extensions"; \
  Description: "Open Chrome extensions page to finish setup"; \
  Flags: postinstall nowait skipifsilent
```

- [ ] **Step 3: Document the port limitation**

Create `installer/README.md`:

```markdown
# Installer notes

## Port conflicts

The bridge defaults to 32177. If that port is taken, the bridge fails to start
and `yavicontrol.exe doctor` reports it.

There is currently no shared configuration between the bridge and the
extension: the bridge reads `YAVICONTROL_PORT`, while the extension stores its
WebSocket URL in `chrome.storage`. Changing the port therefore requires two
edits — the autostart registry value and the URL in the extension popup.

The installer does not attempt to automate this. Detecting the conflict and
changing only one side would produce a silently dead connection, which is worse
than a clear failure. A shared config, or port auto-discovery in the extension,
is the proper fix and is deliberately out of scope for v1.
```

- [ ] **Step 4: Add the build script**

```json
"build:installer": "npm run build:exe && node build/make-crx.js && iscc installer/YaviControl.iss"
```

- [ ] **Step 5: Build it**

```bash
npm run build:installer
```

Expected: `dist/YaviControl-Setup.exe` exists. Requires Inno Setup 6 installed and `iscc` on PATH; if missing, install via `winget install JRSoftware.InnoSetup`.

- [ ] **Step 6: Commit**

```bash
git add installer/ package.json
git commit -m "feat: add Inno Setup installer with per-user install"
```

---

### Task 7: End-to-end install verification

**Files:**
- Create: `docs/installer-testing.md`

**Interfaces:**
- Consumes: `dist/YaviControl-Setup.exe`
- Produces: a documented, repeatable manual test

- [ ] **Step 1: Write the test procedure**

Create `docs/installer-testing.md`:

```markdown
# Installer verification

Run on a Windows account that has never had YaviControl installed. A second
local user account is the cheapest clean environment.

## Install

1. Run `YaviControl-Setup.exe`.
   - If built with path B (policy install): **one UAC prompt is expected.**
     Writing under `HKCU\SOFTWARE\Policies` requires Administrator rights;
     see the spec's risk section.
   - If built with path A (manual extension load): **no UAC prompt should
     appear**, and one would indicate a bug.
2. Confirm SmartScreen appears (expected, unsigned) and "More info → Run
   anyway" proceeds.
3. Complete the wizard with "Start YaviControl now" ticked.

## Verify

| Check | How | Expected |
| --- | --- | --- |
| Bridge running | `curl http://127.0.0.1:32177/health` | `{"ok":true,...}` |
| Autostart set | `reg query HKCU\Software\Microsoft\Windows\CurrentVersion\Run /v YaviControl` | points at the installed exe |
| MCP registered | open `~/.claude.json` | `mcpServers.yavicontrol` present, **all pre-existing servers intact** |
| Extension installed | open Chrome, check `chrome://extensions` | YaviControl present, ID `kjgcjhjkedeiliffkaajbmbaenifdcna` |
| End to end | `"%LOCALAPPDATA%\YaviControl\yavicontrol.exe" doctor` | `[READY] Browser control is available.` |

### Elevated-HKCU test (path B only)

Run the installer **as a standard user who elevates with a different account's
credentials** — not as an administrator elevating themselves. This is the case
that breaks silently.

| Check | Expected |
| --- | --- |
| Install directory | under the *standard user's* `%LOCALAPPDATA%`, not the admin's |
| `Run` key | present in the *standard user's* `HKCU` |
| Policy key | present in the hive Chrome actually reads for that user |

If any land in the administrator's profile, apply the split-install fix noted in
`installer/YaviControl.iss`.

## Uninstall

Remove via Settings → Apps, then confirm all of:

- `%LOCALAPPDATA%\YaviControl` is gone
- the `Run` value is gone
- `HKCU\SOFTWARE\Policies\Google\Chrome\ExtensionSettings\<id>` is gone
- no `yavicontrol.exe` remains in Task Manager

Known limitation: the `mcpServers.yavicontrol` entry in `~/.claude.json` is
**not** removed. Deleting keys from a user's config on uninstall risks damaging
a file that holds unrelated configuration; leaving one stale entry that fails
harmlessly is the safer trade.
```

- [ ] **Step 2: Run the procedure and record results**

Execute every row. Record actual outcomes in the commit message, including anything that failed.

- [ ] **Step 3: Commit**

```bash
git add docs/installer-testing.md
git commit -m "docs: add installer verification procedure"
```

---

## Self-review notes

**Spec coverage.** Every spec section maps to a task: SEA runtime → 2, 3; esbuild → 2; Inno Setup → 6; autostart → 6; policy delivery → 1, 4, 6; fallback path → 6 step 2; MCP registration → 5; port conflict → 6 step 3 (documented rather than automated, with reasoning); build pipeline → 2, 3, 4, 6; testing → 2, 3, 5, 7; uninstall → 6, 7.

**Deliberate scope reductions.** No tray icon (spec, Rejected alternatives). No extension-side port auto-discovery — a shared config is the correct fix and is not needed for v1. No removal of the MCP entry on uninstall, because editing a user's config file on the way out is riskier than leaving a harmless stale key.

**Naming consistency.** `registerMcp(claudeJsonPath, exePath)` is defined in Task 5 and called identically in Task 5 step 5. The `mcp`, `bridge`, `doctor`, `cli`, and `register-mcp` subcommands are defined in Tasks 2 and 5 and used consistently in Tasks 3, 6, and 7. `EXTENSION_ID` is the same literal in `tools/validate.js`, `build/make-crx.js`, and `installer/YaviControl.iss`.

**Known duplication.** The extension ID appears as a literal in four places. Centralising it would mean the Inno Setup script reading a JS constant, which Inno cannot do at compile time. Four literals with a `validate.js` assertion covering three of them is the honest trade.
