// Bundles the ESM MCP server together with the CommonJS bridge and CLI into a
// single CommonJS file, which is the only shape Node's Single Executable
// Application format accepts.
//
// The win is not just format: mcp/node_modules is ~173 MB, almost all of which
// is unreachable at runtime. Tree-shaking leaves only what is actually called.

const esbuild = require("esbuild");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const outfile = path.join(root, "dist", "yavicontrol.bundle.cjs");

esbuild.build({
  entryPoints: [path.join(root, "build", "entry.js")],
  outfile,
  bundle: true,
  platform: "node",
  target: "node24",
  format: "cjs",

  // mcp/server.js derives __dirname from import.meta.url, which does not exist
  // in CommonJS output. Rewrite it to a banner-defined constant computed from
  // __filename so the ESM source needs no changes.
  define: {
    "import.meta.url": "__ESM_IMPORT_META_URL__"
  },
  banner: {
    js: "const __ESM_IMPORT_META_URL__ = require('node:url').pathToFileURL(__filename).toString();"
  },

  // Node builtins are resolved by the runtime, never bundled.
  external: ["node:*"],
  logLevel: "info",
  metafile: true
}).then((result) => {
  const bytes = fs.statSync(outfile).size;
  const inputs = Object.keys(result.metafile.inputs).length;
  console.log(`bundled ${inputs} modules -> ${path.relative(root, outfile)} (${(bytes / 1024).toFixed(0)} KB)`);
}).catch((error) => {
  console.error(error);
  process.exit(1);
});
