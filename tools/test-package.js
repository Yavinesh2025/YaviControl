#!/usr/bin/env node
// Builds the npm package exactly as it would be published, installs it into an
// empty project and checks that both installed commands work. Chrome is not
// required, and a bridge or Chrome that is already in use is never touched.

const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline");
const { spawn, spawnSync } = require("node:child_process");

const root = path.resolve(__dirname, "..");
const host = "127.0.0.1";
const TOOL_COUNT = 13;

// Written out here instead of read from "files" in package.json, so that a
// mistake in that list fails this test.
const PACKAGE_FILES = [
  "LICENSE",
  "README.md",
  "bridge/server.js",
  "extension/background.js",
  "extension/icons/icon128.png",
  "extension/icons/icon16.png",
  "extension/icons/icon32.png",
  "extension/icons/icon48.png",
  "extension/manifest.json",
  "extension/popup.html",
  "extension/popup.js",
  "extension/styles.css",
  "mcp/package.json",
  "mcp/server.js",
  "package.json",
  "server.json",
  "tools/launch-chrome.js",
  "tools/yavi.js"
];

// Checked separately, so that a careless addition to the list above still cannot
// publish the signing key, private notes or a screenshot.
const NEVER_PUBLISH = [
  /\.pem$/i,
  /(^|\/)CLAUDE\.md$/i,
  /(^|\/)(\.claude-backups|node_modules|dist)\//i,
  /^(?!extension\/icons\/).*\.(png|jpe?g|gif|webp|svg|ico|bmp)$/i
];

const messages = [];
let port = 0;
let tempRoot = null;
let server = null;
let serverLog = "";
let strayOutput = "";
let lastRequestId = 0;
let result = null;

main()
  .catch(fail)
  .then(cleanup)
  .catch(fail)
  .then(() => {
    // Printed last, so that an ok result also means nothing was left behind.
    if (!process.exitCode) console.log(JSON.stringify(result, null, 2));
  });

async function main() {
  const manifest = readJson("package.json");
  checkVersions(manifest);

  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "yavicontrol-package-"));
  // Given as a setting, because the folder name may contain spaces.
  const packEnv = { ...process.env, npm_config_pack_destination: tempRoot };
  // npm 12 answers with an object, older versions with a list. This reads both.
  const tarball = Object.values(JSON.parse(runCommand("npm pack --json", root, packEnv)))[0];
  const files = tarball.files.map((file) => file.path);
  checkContents(files);

  const project = path.join(tempRoot, "project");
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, "package.json"), '{ "private": true }\n');
  runCommand(`npm install ../${tarball.filename} --no-audit --no-fund`, project, process.env);
  checkNoPersonalDetails(path.join(project, "node_modules", manifest.name));

  port = await findFreePort();
  const env = npxEnvironment(project);
  startServer(project, env);
  // Waited for first, so that cleanup always finds the bridge, whatever fails next.
  const health = await waitFor("the bridge to start", () => {
    assertServerRunning();
    return readHealth();
  });
  assert(health.bridge?.name === "YaviControl", "The MCP server must start its own bridge.");

  const { serverInfo } = await askServer("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "yavicontrol-package-test", version: manifest.version }
  });
  assert(
    serverInfo?.version === manifest.version,
    `The MCP server reports version ${serverInfo?.version}, but package.json says ${manifest.version}.`
  );
  tellServer({ method: "notifications/initialized" });
  const { tools } = await askServer("tools/list", {});
  assert(tools.length === TOOL_COUNT, `Expected ${TOOL_COUNT} tools, but the MCP server lists ${tools.length}.`);
  assert(!strayOutput, `The MCP server printed something that is not a message: ${strayOutput}`);

  const { commands } = JSON.parse(runCommand("yavi commands", project, env));
  assert(commands?.includes("browser_navigate"), "The yavi command must list the browser commands.");

  result = {
    ok: true,
    message: "YaviControl npm package test passed.",
    package: `${manifest.name}@${manifest.version}`,
    tarball: { bytes: tarball.size, unpackedBytes: tarball.unpackedSize, files },
    checks: {
      sameVersionEverywhere: true,
      onlyRuntimeFiles: true,
      noPersonalDetails: true,
      mcpHandshake: true,
      tools: tools.length,
      commandLineTool: true
    }
  };
}

function checkVersions(manifest) {
  const registryEntry = readJson("server.json");
  const npmPackage = registryEntry.packages[0];
  const versions = {
    "mcp/package.json": readJson("mcp/package.json").version,
    "extension/manifest.json": readJson("extension/manifest.json").version,
    "server.json": registryEntry.version,
    "The npm package in server.json": npmPackage.version
  };
  for (const [name, version] of Object.entries(versions)) {
    assert(version === manifest.version, `${name} says ${version}, but package.json says ${manifest.version}.`);
  }
  // The MCP Registry only accepts an npm package that names its own entry.
  assert(
    registryEntry.name === manifest.mcpName && npmPackage.identifier === manifest.name,
    "server.json and package.json must name each other."
  );
}

function checkContents(files) {
  const secret = files.filter((file) => NEVER_PUBLISH.some((pattern) => pattern.test(file)));
  const extra = files.filter((file) => !PACKAGE_FILES.includes(file));
  const missing = PACKAGE_FILES.filter((file) => !files.includes(file));
  assert(secret.length === 0, `These files must never be published: ${secret.join(", ")}`);
  assert(extra.length === 0, `These files are not on the allowed list: ${extra.join(", ")}`);
  assert(missing.length === 0, `These files are missing from the package: ${missing.join(", ")}`);
}

// Anyone can read a published package, and a version cannot be replaced later.
function checkNoPersonalDetails(installed) {
  const plain = (text) => text.replace(/[\\/]+/g, "/").toLowerCase();
  const folders = [plain(root), plain(os.homedir())];
  for (const file of PACKAGE_FILES.filter((name) => !name.endsWith(".png"))) {
    const text = fs.readFileSync(path.join(installed, file), "utf8");
    assert(!/[\w.+-]+@[\w-]+(\.[\w-]+)*\.[a-z]{2,}/i.test(text), `${file} contains an email address.`);
    assert(!folders.some((folder) => plain(text).includes(folder)), `${file} names a folder on this computer.`);
  }
}

// npx runs a command through the shell with node_modules/.bin first in PATH.
// Doing the same also covers the start file npm writes, a .cmd on Windows.
function npxEnvironment(project) {
  const env = { ...process.env };
  // Windows usually spells it "Path", and adding a second spelling would clash.
  const pathName = Object.keys(env).find((name) => name.toUpperCase() === "PATH") || "PATH";
  env[pathName] = [path.join(project, "node_modules", ".bin"), env[pathName]].join(path.delimiter);
  env.YAVICONTROL_HOST = host;
  env.YAVICONTROL_PORT = String(port);
  env.YAVICONTROL_AUTOLAUNCH = "0";
  return env;
}

function startServer(project, env) {
  server = spawn("yavicontrol", { cwd: project, env, shell: true, windowsHide: true });
  server.on("error", (error) => { serverLog += error.message; });
  server.stderr.on("data", (chunk) => { serverLog += String(chunk); });
  server.stdin.on("error", () => {}); // assertServerRunning() reports a server that is gone.
  // MCP clients read every line on stdout as a message, so nothing else may appear there.
  readline.createInterface({ input: server.stdout }).on("line", (line) => {
    try {
      messages.push(JSON.parse(line));
    } catch {
      strayOutput ||= line;
    }
  });
}

function assertServerRunning() {
  assert(server.exitCode === null, `The yavicontrol command stopped with code ${server.exitCode}.`);
}

function tellServer(message) {
  server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
}

async function askServer(method, params) {
  const id = ++lastRequestId;
  tellServer({ id, method, params });
  const reply = await waitFor(`an answer to ${method}`, () => {
    assertServerRunning();
    return messages.find((message) => message.id === id);
  });
  assert(reply.result, `The MCP server refused ${method}: ${JSON.stringify(reply.error)}`);
  return reply.result;
}

function readHealth() {
  return fetch(`http://${host}:${port}/health`, { signal: AbortSignal.timeout(2000) })
    .then((response) => response.json())
    .catch(() => null);
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.on("error", reject);
    probe.listen(0, host, () => {
      const address = probe.address();
      probe.close((error) => error ? reject(error) : resolve(address.port));
    });
  });
}

async function cleanup() {
  if (server) {
    // Closing stdin is how an MCP client says goodbye.
    server.stdin.end();
    const stopped = () => server.exitCode !== null || server.signalCode !== null;
    await waitFor("the MCP server to stop", stopped).catch(() => killProcessTree(server.pid));
    await stopBridge();
  }
  if (tempRoot) {
    // Windows can keep a file busy for a moment after its program has stopped.
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

// The bridge keeps running after the MCP server on purpose, so it has to be
// found by its port. It must also be running from this test's own folder,
// because stopping any other program could cut off someone's browser.
async function stopBridge() {
  if (!(await readHealth())) return;
  const owner = findPortOwner();
  assert(owner, `The test bridge on port ${port} could not be found, so it is still running.`);
  assert(
    owner.commandLine.includes(path.basename(tempRoot)),
    `Port ${port} belongs to another program (PID ${owner.pid}), which was left alone.`
  );
  process.kill(owner.pid);
  await waitFor("the test bridge to stop", async () => !(await readHealth()));
}

function findPortOwner() {
  let line = "";
  if (process.platform === "win32") {
    // Not netstat, because its output is translated on some systems.
    line = output("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      `Get-NetTCPConnection -State Listen -LocalPort ${port} | ForEach-Object { ` +
      `Get-CimInstance Win32_Process -Filter "ProcessId=$($_.OwningProcess)" } | ForEach-Object { ` +
      `"$($_.ProcessId) $($_.CommandLine)" }`]);
  } else {
    // macOS comes with lsof, some Linux systems only with ss.
    const found = output("lsof", ["-nP", "-t", `-iTCP:${port}`, "-sTCP:LISTEN"]) ||
      output("ss", ["-ltnpH", `sport = :${port}`]);
    const pid = /(?:^|pid=)(\d+)/m.exec(found)?.[1];
    if (pid) line = output("ps", ["-ww", "-o", "pid=,args=", "-p", pid]);
  }
  const match = /^\s*(\d+) (.+)/.exec(line);
  return match && { pid: Number(match[1]), commandLine: match[2] };
}

function output(command, args) {
  return spawnSync(command, args, { encoding: "utf8", windowsHide: true, timeout: 20000 }).stdout || "";
}

function runCommand(command, cwd, env) {
  const run = spawnSync(command, { cwd, env, encoding: "utf8", shell: true, windowsHide: true, timeout: 60000 });
  assert(run.status === 0, `"${command}" failed. ${run.error?.message || run.stderr}`);
  return run.stdout;
}

function killProcessTree(pid) {
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true
    });
    return;
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    // Process already stopped.
  }
}

async function waitFor(what, check, timeoutMs = 20000) {
  const giveUpAt = Date.now() + timeoutMs;
  while (Date.now() < giveUpAt) {
    const found = await check();
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Gave up waiting for ${what}.`);
}

function readJson(relativePath) {
  return JSON.parse(fs.readFileSync(path.join(root, relativePath), "utf8"));
}

function fail(error) {
  console.error(error.message || error);
  if (serverLog.trim()) console.error(serverLog.trim());
  serverLog = "";
  process.exitCode = 1;
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}
