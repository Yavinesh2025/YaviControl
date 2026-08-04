// Single entry point for the bundled/SEA build.
//
// A SEA executable has exactly one entry, so every command family is reached
// by dispatching on a subcommand argument: `yavicontrol bridge`,
// `yavicontrol mcp`, `yavicontrol doctor`, `yavicontrol cli <args>`.
//
// argv layout differs between `node build/entry.js bridge` (argv[2]) and a SEA
// binary (`yavicontrol.exe bridge`, where argv[1] is the subcommand because
// there is no script path). Rather than assume either, locate the first
// argument that matches a known subcommand.

const SUBCOMMANDS = new Set(["bridge", "mcp", "doctor", "cli", "launch-chrome"]);

function parseArgv(argv) {
  for (let i = 1; i < argv.length; i += 1) {
    if (SUBCOMMANDS.has(argv[i])) {
      return { sub: argv[i], rest: argv.slice(i + 1) };
    }
  }
  return { sub: null, rest: [] };
}

// tools/yavi.js reads process.argv.slice(2) at module load and immediately
// calls main(), so argv must be correct *before* it is required.
function runCli(args) {
  process.argv = [process.argv[0], "yavicontrol", ...args];
  require("../tools/yavi.js");
}

async function main() {
  const { sub, rest } = parseArgv(process.argv);

  switch (sub) {
    case "bridge":
      // bridge/server.js calls server.listen() at module scope.
      require("../bridge/server.js");
      break;

    case "mcp":
      await import("../mcp/server.js");
      break;

    case "launch-chrome":
      // mcp/server.js re-invokes the executable with this subcommand when it
      // needs the managed Chrome profile, because tools/launch-chrome.js does
      // not exist on disk in a SEA build.
      process.argv = [process.argv[0], "launch-chrome", ...rest];
      require("../tools/launch-chrome.js");
      break;

    case "doctor":
      runCli(["doctor"]);
      break;

    case "cli":
      runCli(rest);
      break;

    // `register-mcp` is wired up in Task 5, once build/register-mcp.js exists.
    // Listing it in SUBCOMMANDS already would resolve to a missing module and
    // break the bundle.

    default: {
      console.log([
        "Usage: yavicontrol <command> [args]",
        "",
        "  bridge         Start the local bridge (HTTP + WebSocket hub)",
        "  mcp            Run the MCP stdio server for Claude Code",
        "  doctor         Report bridge and extension connection state",
        "  cli <args>     Run a CLI command (health, open, command, eval, ...)"
      ].join("\n"));

      // Asking for help is not an error, but a typo'd command is - otherwise a
      // mistyped subcommand in a script would pass silently. argv[1] is the
      // script or executable path depending on build mode, so ignore anything
      // that looks like one when deciding whether the user supplied a command.
      const supplied = process.argv
        .slice(1)
        .filter((arg) => !/\.(cjs|mjs|js|exe)$/i.test(arg));
      process.exit(supplied.length > 0 ? 1 : 0);
    }
  }
}

main().catch((error) => {
  console.error(error && error.stack ? error.stack : String(error));
  process.exit(1);
});
