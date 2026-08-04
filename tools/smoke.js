#!/usr/bin/env node
// Starts an isolated bridge and verifies its public health, command, and
// browser-request protection behavior. Chrome is not required.

const http = require("node:http");
const net = require("node:net");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");

const root = path.resolve(__dirname, "..");
const host = process.env.YAVICONTROL_HOST || "127.0.0.1";
let port = Number(process.env.YAVICONTROL_PORT || 0);

let bridgeProcess = null;
let bridgeOutput = "";
let bridgeSpawnError = null;

main().catch((error) => {
  console.error(error.message || error);
  if (bridgeOutput.trim()) {
    console.error(bridgeOutput.trim());
  }
  process.exitCode = 1;
}).finally(cleanup);

async function main() {
  if (!port) {
    port = await findFreePort();
  }

  bridgeProcess = spawn(process.execPath, [path.join(root, "bridge", "server.js")], {
    cwd: root,
    env: { ...process.env, YAVICONTROL_HOST: host, YAVICONTROL_PORT: String(port) },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true
  });
  bridgeProcess.stdout.on("data", (chunk) => {
    bridgeOutput += String(chunk);
  });
  bridgeProcess.stderr.on("data", (chunk) => {
    bridgeOutput += String(chunk);
  });
  bridgeProcess.on("error", (error) => {
    bridgeSpawnError = error;
  });

  const health = await waitForHealth();
  assert(health.ok === true, "Health response must include ok=true.");
  assert(health.bridge?.name === "YaviControl", "Health response must identify YaviControl.");
  assert(health.bridge?.port === port, "Health response must report the isolated bridge port.");
  assert(health.extension?.connected === false, "Fresh bridge must start without an extension peer.");
  assert(Array.isArray(health.extension?.sessions), "Health response must expose selectable sessions.");

  const commandsResponse = await request("GET", "/commands");
  assert(commandsResponse.statusCode === 200, "GET /commands must return HTTP 200.");
  assert(
    Array.isArray(commandsResponse.payload?.commands) &&
      commandsResponse.payload.commands.includes("browser_navigate") &&
      commandsResponse.payload.commands.includes("debugger.command"),
    "Command list must expose both high-level and low-level control surfaces."
  );

  const missingExtension = await request("POST", "/command", {
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ command: "meta.capabilities", params: {} })
  });
  assert(missingExtension.statusCode === 503, "Commands without an extension must return HTTP 503.");

  const unsafeContentType = await request("POST", "/command", {
    headers: { "Content-Type": "text/plain" },
    body: JSON.stringify({ command: "tabs.query", params: {} })
  });
  assert(unsafeContentType.statusCode === 415, "text/plain command requests must be rejected.");

  const browserOrigin = await request("POST", "/command", {
    headers: {
      "Content-Type": "application/json",
      "Origin": "https://example.com"
    },
    body: JSON.stringify({ command: "tabs.query", params: {} })
  });
  assert(browserOrigin.statusCode === 403, "Browser-originated HTTP commands must be rejected.");

  console.log(JSON.stringify({
    ok: true,
    message: "YaviControl isolated bridge smoke test passed.",
    bridge: health.bridge,
    checks: {
      healthSchema: true,
      commandSurface: true,
      missingExtension: true,
      contentTypeProtection: true,
      browserOriginProtection: true
    }
  }, null, 2));
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.on("error", reject);
    probe.listen(0, host, () => {
      const address = probe.address();
      probe.close((error) => {
        if (error) reject(error);
        else resolve(address.port);
      });
    });
  });
}

async function waitForHealth() {
  const startedAt = Date.now();
  while (Date.now() - startedAt < 10000) {
    if (bridgeSpawnError) {
      throw new Error(`Bridge could not start: ${bridgeSpawnError.message}`);
    }
    if (bridgeProcess?.exitCode !== null) {
      throw new Error(`Bridge exited before becoming healthy (code ${bridgeProcess.exitCode}).`);
    }
    const response = await request("GET", "/health").catch(() => null);
    if (response?.statusCode === 200 && response.payload?.ok === true) {
      return response.payload;
    }
    await delay(100);
  }
  throw new Error("Bridge did not become healthy within 10 seconds.");
}

function request(method, pathname, { headers = {}, body = "" } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host,
      port,
      path: pathname,
      method,
      headers: body
        ? { ...headers, "Content-Length": Buffer.byteLength(body) }
        : headers
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        let payload = null;
        try {
          payload = raw ? JSON.parse(raw) : null;
        } catch {
          // Tests below report the schema mismatch with a focused assertion.
        }
        resolve({ statusCode: res.statusCode, headers: res.headers, payload, raw });
      });
    });
    req.setTimeout(5000, () => req.destroy(new Error(`Request timed out: ${method} ${pathname}`)));
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function cleanup() {
  if (bridgeProcess?.pid) {
    killProcessTree(bridgeProcess.pid);
  }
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

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
