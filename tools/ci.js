#!/usr/bin/env node
// Local CI for YaviControl.
//   node tools/ci.js --quick   static checks, run before every commit (.githooks/pre-commit)
//   node tools/ci.js           everything; a pass is recorded in .ci/last-pass.json
// Nothing here touches a bridge or a Chrome that is already in use.

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const root = path.resolve(__dirname, "..");
const quick = process.argv.includes("--quick");
const startedAt = Date.now();
const results = [];

step("static validation", script("tools/validate.js"));
step("same version everywhere", sameVersionEverywhere);
step("nothing private is staged", nothingPrivateStaged);
if (!quick) {
  step("regression tests", script("tools/test.js"));
  step("bridge smoke test", script("tools/smoke.js"));
  step("npm package test", script("tools/test-package.js"));
}

const failed = results.filter((result) => !result.ok);
const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
console.log(`\n${failed.length ? "CI FAILED" : "CI PASSED"}: ${results.length - failed.length}/${results.length} checks (${quick ? "quick" : "full"}, ${seconds}s)`);

if (!failed.length && !quick) {
  const status = git(["status", "--porcelain"]);
  fs.mkdirSync(path.join(root, ".ci"), { recursive: true });
  fs.writeFileSync(path.join(root, ".ci", "last-pass.json"), JSON.stringify({
    commit: git(["rev-parse", "--verify", "HEAD"]),
    treeClean: status === null ? null : status === "",
    version: readJson("package.json").version,
    mode: "full",
    time: new Date().toISOString()
  }, null, 2) + "\n");
  console.log("Wrote .ci/last-pass.json");
}
process.exit(failed.length ? 1 : 0);

function step(name, run) {
  const began = Date.now();
  let problem;
  try {
    problem = run();
  } catch (error) {
    problem = error.message || String(error);
  }
  results.push({ name, ok: !problem });
  console.log(`${problem ? "FAIL" : "PASS"}  ${name}  (${((Date.now() - began) / 1000).toFixed(1)}s)`);
  if (problem) console.log(String(problem).split("\n").map((line) => "        " + line).join("\n"));
}

function script(relativePath) {
  return () => {
    const result = spawnSync(process.execPath, [path.join(root, relativePath)], {
      cwd: root,
      encoding: "utf8",
      windowsHide: true
    });
    if (result.status === 0) return null;
    return (result.stderr || result.stdout || `exit code ${result.status}`).trim().split("\n").slice(-15).join("\n");
  };
}

// A release needs the same number in all of these. Found here at commit time
// instead of when publishing.
function sameVersionEverywhere() {
  const expected = readJson("package.json").version;
  const registry = readJson("server.json");
  const lock = readJson("package-lock.json");
  const mcpLock = readJson("mcp/package-lock.json");
  const found = {
    "mcp/package.json": readJson("mcp/package.json").version,
    "extension/manifest.json": readJson("extension/manifest.json").version,
    "server.json": registry.version,
    "server.json (npm package)": registry.packages?.[0]?.version,
    "package-lock.json": lock.version,
    "package-lock.json (root package)": lock.packages?.[""]?.version,
    "mcp/package-lock.json": mcpLock.version,
    "mcp/package-lock.json (root package)": mcpLock.packages?.[""]?.version,
    "mcp/server.js": /name: "yavicontrol", version: "([^"]+)"/.exec(read("mcp/server.js"))?.[1]
  };
  const wrong = Object.entries(found).filter(([, version]) => version !== expected);
  return wrong.length
    ? wrong.map(([name, version]) => `${name} says ${version}, but package.json says ${expected}.`).join("\n")
    : null;
}

// The repository is public. The signing key, private notes and stray pictures
// in the root folder must never be committed.
function nothingPrivateStaged() {
  const staged = git(["diff", "--cached", "--name-only"]);
  if (staged === null) return null; // Not a git checkout, for example an unpacked archive.
  const forbidden = [
    /\.pem$/i,
    /(^|\/)CLAUDE\.md$/i,
    /(^|\/)\.claude-backups\//i,
    /(^|\/)\.env(\.|$)/i,
    /^[^/]+\.(png|jpe?g|gif|webp|bmp)$/i
  ];
  const found = staged.split("\n").filter((file) => file && forbidden.some((pattern) => pattern.test(file)));
  return found.length ? "Staged, but must stay out of the repository:\n" + found.join("\n") : null;
}

function git(args) {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true });
  return result.status === 0 ? result.stdout.trim() : null;
}

function read(relativePath) {
  return fs.readFileSync(path.join(root, relativePath), "utf8");
}

function readJson(relativePath) {
  return JSON.parse(read(relativePath));
}
