#!/usr/bin/env node
// Verifies the build output: the esbuild bundle exists, is genuinely CommonJS,
// and carries both command families. Node's SEA format accepts one CommonJS
// entry point, so an ESM artefact here fails later in a much more confusing way.

const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const bundlePath = path.join(root, "dist", "yavicontrol.bundle.cjs");
const checks = {};

checks.bundleExists = fs.existsSync(bundlePath);

if (checks.bundleExists) {
  const source = fs.readFileSync(bundlePath, "utf8");
  // esbuild rewrites ESM to CJS; a surviving top-level `import` or
  // `import.meta` means the format option did not take effect.
  checks.isCommonJs = !source.includes("import.meta") && !/^\s*import\s+[\w{*]/m.test(source);
  checks.hasMcpSdk = source.includes("StdioServerTransport") || source.includes("modelcontextprotocol");
  checks.hasBridge = source.includes("YAVICONTROL_PORT");
  checks.hasCli = source.includes("yavicontrol");
  // The point of bundling is to leave 173 MB of node_modules behind.
  checks.underTenMB = fs.statSync(bundlePath).size < 10 * 1024 * 1024;
} else {
  Object.assign(checks, {
    isCommonJs: false,
    hasMcpSdk: false,
    hasBridge: false,
    hasCli: false,
    underTenMB: false
  });
}

// --- Standalone executable ------------------------------------------------

const { spawnSync } = require("node:child_process");
const exePath = path.join(root, "dist", "yavicontrol.exe");

checks.exeExists = fs.existsSync(exePath);

if (checks.exeExists) {
  const usage = spawnSync(exePath, [], { encoding: "utf8", windowsHide: true, timeout: 30000 });
  checks.exePrintsUsage = (usage.stdout || "").includes("Usage: yavicontrol");
  checks.exeHelpExitsZero = usage.status === 0;

  const typo = spawnSync(exePath, ["brige"], { encoding: "utf8", windowsHide: true, timeout: 30000 });
  checks.exeTypoExitsOne = typo.status === 1;

  // doctor exercises the whole CLI path inside the binary. It exits non-zero
  // when nothing is connected, so assert on output rather than status.
  const doctor = spawnSync(exePath, ["doctor"], { encoding: "utf8", windowsHide: true, timeout: 40000 });
  checks.exeRunsDoctor = `${doctor.stdout}${doctor.stderr}`.includes("YaviControl doctor");
} else {
  Object.assign(checks, {
    exePrintsUsage: false,
    exeHelpExitsZero: false,
    exeTypoExitsOne: false,
    exeRunsDoctor: false
  });
}

// --- SEA-safe subprocess spawning -----------------------------------------
// Inside a SEA binary there is no bridge/server.js on disk, so the MCP server
// must re-invoke the executable with a subcommand instead of a script path.
const mcpSource = fs.readFileSync(path.join(root, "mcp", "server.js"), "utf8");
checks.mcpDetectsSea = mcpSource.includes("node:sea") || mcpSource.includes("isSea");
checks.mcpSpawnsSubcommand = mcpSource.includes('"bridge"') && mcpSource.includes('"launch-chrome"');

const ok = Object.values(checks).every(Boolean);
console.log(JSON.stringify({ ok, checks }, null, 2));
process.exit(ok ? 0 : 1);
