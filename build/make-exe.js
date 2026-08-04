// Turns the bundle into a standalone Windows executable using Node's Single
// Executable Application support: generate a blob from the bundle, copy the
// node binary, then inject the blob into that copy with postject.

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const dist = path.join(root, "dist");
const bundlePath = path.join(dist, "yavicontrol.bundle.cjs");
const blobPath = path.join(dist, "yavicontrol.blob");
const exePath = path.join(dist, "yavicontrol.exe");

if (!fs.existsSync(bundlePath)) {
  console.error("Missing dist/yavicontrol.bundle.cjs — run `npm run build:bundle` first.");
  process.exit(1);
}

fs.mkdirSync(dist, { recursive: true });

console.log("generating SEA blob...");
execFileSync(process.execPath,
  ["--experimental-sea-config", path.join(root, "build", "sea-config.json")],
  { stdio: "inherit", cwd: root });

console.log("copying node binary...");
// Remove first: overwriting a running or locked exe fails opaquely on Windows.
fs.rmSync(exePath, { force: true });
fs.copyFileSync(process.execPath, exePath);

console.log("injecting blob...");
// Invoke postject's CLI directly with node rather than through `npx --shell`.
// execFileSync cannot run a .cmd shim without shell:true, and shell:true with
// arguments is deprecated (DEP0190) and slated to become an error.
const postjectCli = require.resolve("postject/dist/cli.js");
execFileSync(process.execPath, [
  postjectCli, exePath, "NODE_SEA_BLOB", blobPath,
  "--sentinel-fuse", "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2",
  "--overwrite"
], { stdio: "inherit" });

const mb = (fs.statSync(exePath).size / (1024 * 1024)).toFixed(1);
console.log(`built -> ${path.relative(root, exePath)} (${mb} MB)`);
