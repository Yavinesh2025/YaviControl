// YaviControl bridge (the "hub").
//
// A dependency-free localhost server that both AI clients converge on:
//   - Codex / terminal call  POST /command  over HTTP.
//   - Claude Code's MCP server (mcp/server.js) also calls POST /command.
//   - The YaviControl Chrome extension connects as a WebSocket client on /ws.
//
// Commands received over HTTP are forwarded to the connected extension over the
// WebSocket and the extension's response is returned to the caller. The
// WebSocket framing is implemented by hand so this file needs no npm packages.

const crypto = require("node:crypto");
const http = require("node:http");
const { EventEmitter } = require("node:events");

const DEFAULT_PORT = Number(process.env.YAVICONTROL_PORT || 32177);
const HOST = process.env.YAVICONTROL_HOST || "127.0.0.1";
const MAX_BODY_BYTES = 20 * 1024 * 1024;
const MAX_WS_MESSAGE_BYTES = 25 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 45000;
const HEARTBEAT_INTERVAL_MS = 10000;
const PEER_STALE_MS = 30000;
const SUSPECT_GRACE_MS = 5000;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost"]);

if (!LOOPBACK_HOSTS.has(HOST.toLowerCase())) {
  console.error(
    "YaviControl only listens on localhost. Set YAVICONTROL_HOST to 127.0.0.1 or localhost."
  );
  process.exit(1);
}

// Full command surface the extension understands (high-level + low-level).
const COMMANDS = [
  "meta.capabilities",
  "browser_navigate",
  "browser_screenshot",
  "browser_get_content",
  "browser_click",
  "browser_type",
  "browser_evaluate",
  "browser_wait_for",
  "browser_scroll",
  "browser_list_tabs",
  "browser_switch_tab",
  "browser_back",
  "browser_forward",
  "browser_press_key",
  "tabs.query",
  "tabs.create",
  "tabs.update",
  "tabs.remove",
  "tabs.reload",
  "tabs.captureVisibleTab",
  "windows.getAll",
  "windows.create",
  "windows.update",
  "windows.remove",
  "scripting.execute",
  "debugger.attach",
  "debugger.command",
  "debugger.eval",
  "debugger.detach",
  "input.click",
  "input.type",
  "cookies.getAll",
  "history.search",
  "downloads.download",
  "storage.get",
  "storage.set",
  "storage.remove",
  "storage.clear",
  "chrome.call"
];

const peers = new Set();
const pending = new Map();
let commandCounter = 0;
let lastHello = null;
let lastDisconnectedAt = null;

const server = http.createServer(handleHttpRequest);

server.on("upgrade", (request, socket) => {
  if (request.url !== "/ws") {
    socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
    socket.destroy();
    return;
  }

  const origin = request.headers.origin || "";
  const originMatch = /^chrome-extension:\/\/([a-p]{32})$/i.exec(origin);
  if (!originMatch) {
    socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
    socket.destroy();
    return;
  }

  const key = request.headers["sec-websocket-key"];
  if (!key) {
    socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
    socket.destroy();
    return;
  }

  const accept = crypto
    .createHash("sha1")
    .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest("base64");

  socket.write([
    "HTTP/1.1 101 Switching Protocols",
    "Upgrade: websocket",
    "Connection: Upgrade",
    `Sec-WebSocket-Accept: ${accept}`,
    "\r\n"
  ].join("\r\n"));

  socket.setNoDelay(true);
  socket.setKeepAlive(true, 15000);

  const peer = new WebSocketPeer(socket, originMatch[1]);
  peer.helloTimer = setTimeout(() => {
    peer.socket.destroy(new Error("Extension did not identify itself."));
  }, 5000);

  peer.on("message", (text) => handlePeerMessage(peer, text));
  peer.on("error", (error) => {
    removePeer(peer, error);
    console.error("Extension WebSocket error:", error.message);
  });
  peer.on("close", () => {
    removePeer(peer, new Error("The extension disconnected."));
  });
});

server.on("error", (error) => {
  if (error && error.code === "EADDRINUSE") {
    console.error(
      `YaviControl bridge port ${DEFAULT_PORT} is already in use. ` +
      `A bridge is likely already running — reuse it, or set YAVICONTROL_PORT to a free port.`
    );
  } else {
    console.error("YaviControl bridge error:", error.message);
  }
  process.exit(1);
});

server.listen(DEFAULT_PORT, HOST, () => {
  console.log(`YaviControl bridge listening on http://${HOST}:${DEFAULT_PORT}`);
  console.log(`  HTTP commands: POST http://${HOST}:${DEFAULT_PORT}/command`);
  console.log(`  Extension WS:  ws://${HOST}:${DEFAULT_PORT}/ws`);
  console.log("Load the Chrome extension from the extension folder, then run:");
  console.log("  node tools/yavi.js health");
});

// Heartbeat: ping every peer on an interval. The browser's network stack
// answers WS protocol pings even while the MV3 service worker is asleep, so a
// live peer's lastSeenAt keeps refreshing; a dead socket is culled within
// ~PEER_STALE_MS and its pending commands are rejected via removePeer.
const heartbeatTimer = setInterval(() => {
  const now = Date.now();
  for (const peer of peers) {
    const idleMs = now - Date.parse(peer.lastSeenAt);
    if (peer.suspectAt && Date.parse(peer.lastSeenAt) > peer.suspectAt) {
      peer.suspectAt = null; // answered since being suspected — it is alive
    }
    if (idleMs > PEER_STALE_MS || (peer.suspectAt && now - peer.suspectAt > SUSPECT_GRACE_MS)) {
      peer.socket.destroy(new Error("Extension connection went stale (no traffic)."));
      continue;
    }
    try { peer.sendPing(); } catch { /* destroy path will clean up */ }
  }
}, HEARTBEAT_INTERVAL_MS);
heartbeatTimer.unref();

function handleHttpRequest(request, response) {
  const expectedHosts = new Set([
    `127.0.0.1:${DEFAULT_PORT}`,
    `localhost:${DEFAULT_PORT}`
  ]);
  const requestHost = String(request.headers.host || "").toLowerCase();
  if (!expectedHosts.has(requestHost)) {
    return sendJson(response, 400, {
      ok: false,
      error: { message: "Invalid Host header. Use the configured localhost bridge address." }
    });
  }

  let url;
  try {
    url = new URL(request.url, `http://127.0.0.1:${DEFAULT_PORT}`);
  } catch {
    return sendJson(response, 400, {
      ok: false,
      error: { message: "Invalid request URL." }
    });
  }

  if (request.method === "GET" && url.pathname === "/") {
    return sendJson(response, 200, {
      name: "YaviControl bridge",
      endpoints: {
        health: "GET /health",
        command: "POST /command",
        commands: "GET /commands"
      }
    });
  }

  if (request.method === "GET" && url.pathname === "/health") {
    return sendJson(response, 200, healthPayload());
  }

  if (request.method === "GET" && url.pathname === "/commands") {
    return sendJson(response, 200, { commands: COMMANDS });
  }

  if (request.method === "POST" && url.pathname === "/command") {
    if (request.headers.origin) {
      return sendJson(response, 403, {
        ok: false,
        error: { message: "Browser-originated HTTP commands are not allowed." }
      });
    }
    const contentType = String(request.headers["content-type"] || "");
    if (!/^application\/json(?:\s*;|$)/i.test(contentType)) {
      return sendJson(response, 415, {
        ok: false,
        error: { message: "POST /command requires Content-Type: application/json." }
      });
    }
    return readJsonBody(request)
      .then((body) => forwardCommand(body))
      .then((result) => sendJson(response, 200, result))
      .catch((error) => sendJson(response, error.statusCode || 500, {
        ok: false,
        error: serializeError(error)
      }));
  }

  return sendJson(response, 404, { ok: false, error: { message: "Not found." } });
}

function healthPayload() {
  return {
    ok: true,
    bridge: {
      name: "YaviControl",
      host: HOST,
      port: DEFAULT_PORT,
      uptimeSeconds: Math.round(process.uptime())
    },
    extension: {
      connected: peers.size > 0,
      connectionCount: peers.size,
      lastHello,
      lastDisconnectedAt,
      pendingCommands: pending.size,
      sessions: Array.from(peers, (peer) => ({
        ...peer.hello,
        lastSeenAt: peer.lastSeenAt,
        idleMs: Date.now() - Date.parse(peer.lastSeenAt)
      }))
    }
  };
}

function readJsonBody(request) {
  return new Promise((resolve, reject) => {
    let bytes = 0;
    const chunks = [];

    request.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) {
        const error = new Error("Request body is too large.");
        error.statusCode = 413;
        reject(error);
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });

    request.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw ? JSON.parse(raw) : {});
      } catch (error) {
        error.statusCode = 400;
        reject(error);
      }
    });

    request.on("error", reject);
  });
}

function forwardCommand(body) {
  let peer;
  if (body.sessionId) {
    peer = Array.from(peers).find((candidate) => candidate.sessionId === body.sessionId);
    if (!peer) {
      const error = new Error(`No connected extension session matches "${body.sessionId}".`);
      error.statusCode = 404;
      throw error;
    }
  } else if (peers.size === 1) {
    peer = Array.from(peers)[0];
  } else if (peers.size > 1) {
    // If every connected peer claims the same extension, the older sockets are
    // stale duplicates from a service-worker/Chrome restart — route to the
    // newest connection instead of failing. Only genuinely different
    // extensions are ambiguous enough to require a sessionId.
    const extensionIds = new Set(
      Array.from(peers, (candidate) => candidate.hello?.extensionId)
    );
    if (extensionIds.size === 1) {
      peer = Array.from(peers).reduce((newest, candidate) =>
        Date.parse(candidate.hello.at) > Date.parse(newest.hello.at) ? candidate : newest
      );
    } else {
      const error = new Error(
        "Multiple Chrome extension sessions are connected. Send a sessionId from GET /health."
      );
      error.statusCode = 409;
      throw error;
    }
  } else {
    const error = new Error("No YaviControl extension is connected. Open Chrome with the extension loaded and enabled.");
    error.statusCode = 503;
    throw error;
  }

  const command = body.command;
  if (!command || typeof command !== "string") {
    const error = new Error("Request body must include a command string.");
    error.statusCode = 400;
    throw error;
  }

  const id = body.id || `cmd-${Date.now()}-${++commandCounter}`;
  if (pending.has(id)) {
    const error = new Error(`A command with id "${id}" is already in progress.`);
    error.statusCode = 409;
    throw error;
  }
  const timeoutMs = normalizeTimeout(body.timeoutMs);
  const message = {
    id,
    type: "command",
    command,
    params: body.params || {},
    deadlineAt: Date.now() + timeoutMs
  };

  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      pending.delete(id);
      const error = new Error(
        `Command timed out after ${timeoutMs}ms: ${command}. ` +
        "The extension may still finish the action; check browser state before retrying."
      );
      error.statusCode = 504;
      reject(error);
    }, timeoutMs);

    pending.set(id, { resolve, reject, timeout, peer });
    try {
      peer.sendJson(message);
    } catch (error) {
      pending.delete(id);
      clearTimeout(timeout);
      error.statusCode = 503;
      reject(error);
    }
  });
}

function normalizeTimeout(value) {
  if (value === undefined) {
    return DEFAULT_TIMEOUT_MS;
  }
  const timeout = Number(value);
  if (!Number.isFinite(timeout) || timeout < 1 || timeout > 300000) {
    return DEFAULT_TIMEOUT_MS;
  }
  return timeout;
}

function handlePeerMessage(peer, text) {
  let message;
  try {
    message = JSON.parse(text);
  } catch (error) {
    console.error("Invalid JSON from extension:", error.message);
    return;
  }

  peer.lastSeenAt = new Date().toISOString();

  if (message.type === "hello") {
    if (
      message.name !== "YaviControl" ||
      message.extensionId !== peer.extensionId ||
      !Array.isArray(message.capabilities)
    ) {
      peer.socket.destroy(new Error("Extension identity did not match its WebSocket origin."));
      return;
    }
    clearTimeout(peer.helloTimer);
    peer.helloTimer = null;
    peer.ready = true;
    peers.add(peer);
    peer.hello = {
      at: peer.lastSeenAt,
      sessionId: peer.sessionId,
      name: message.name,
      extensionId: message.extensionId,
      version: message.version,
      capabilities: message.capabilities
    };
    lastHello = peer.hello;
    // A fresh hello from the same extension usually means the old socket is a
    // stale duplicate left behind by a service-worker/Chrome restart. Mark it
    // suspect and ping it: if it doesn't answer within the grace period the
    // heartbeat culls it.
    for (const other of peers) {
      if (other !== peer && other.hello?.extensionId === message.extensionId) {
        other.suspectAt = Date.now();
        try { other.sendPing(); } catch { /* heartbeat will cull it */ }
      }
    }
    return;
  }

  if (message.type === "pong") {
    return;
  }

  if (message.type === "ping") {
    peer.sendJson({ type: "pong", at: new Date().toISOString() });
    return;
  }

  if (message.type === "response" && message.id && pending.has(message.id)) {
    const entry = pending.get(message.id);
    if (entry.peer !== peer) {
      console.error("Ignored a response from the wrong extension peer.");
      return;
    }
    pending.delete(message.id);
    clearTimeout(entry.timeout);
    entry.resolve(message);
    return;
  }

  if (message.type === "error") {
    console.error("Extension error:", message.error?.message || message);
  }
}

function removePeer(peer, reason) {
  clearTimeout(peer.helloTimer);
  peer.helloTimer = null;
  const wasReady = peers.delete(peer);
  if (wasReady) {
    lastDisconnectedAt = new Date().toISOString();
  }

  for (const [id, entry] of pending) {
    if (entry.peer !== peer) continue;
    pending.delete(id);
    clearTimeout(entry.timeout);
    const error = new Error(reason?.message || "The extension disconnected before the command completed.");
    error.statusCode = 503;
    entry.reject(error);
  }
}

function sendJson(response, statusCode, payload) {
  const data = JSON.stringify(payload, null, 2);
  response.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(data),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  response.end(data);
}

function serializeError(error) {
  return {
    name: error?.name || "Error",
    message: error?.message || String(error),
    stack: error?.stack
  };
}

class WebSocketPeer extends EventEmitter {
  constructor(socket, extensionId) {
    super();
    this.socket = socket;
    this.extensionId = extensionId;
    this.sessionId = crypto.randomUUID();
    this.ready = false;
    this.hello = null;
    this.helloTimer = null;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.lastSeenAt = new Date().toISOString();
    this.suspectAt = null;

    socket.on("data", (chunk) => this.handleData(chunk));
    socket.on("close", () => this.emit("close"));
    socket.on("error", (error) => this.emit("error", error));
  }

  handleData(chunk) {
    try {
      this.buffer = Buffer.concat([this.buffer, chunk]);

      while (this.buffer.length >= 2) {
        const frame = this.readFrame();
        if (!frame) {
          return;
        }
        this.handleFrame(frame);
      }
    } catch (error) {
      this.emit("error", error);
      this.socket.destroy();
    }
  }

  readFrame() {
    const first = this.buffer[0];
    const second = this.buffer[1];
    const fin = Boolean(first & 0x80);
    const opcode = first & 0x0f;
    const masked = Boolean(second & 0x80);
    let length = second & 0x7f;
    let offset = 2;

    if (length === 126) {
      if (this.buffer.length < offset + 2) {
        return null;
      }
      length = this.buffer.readUInt16BE(offset);
      offset += 2;
    } else if (length === 127) {
      if (this.buffer.length < offset + 8) {
        return null;
      }
      const bigLength = this.buffer.readBigUInt64BE(offset);
      if (bigLength > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new Error("WebSocket frame is too large.");
      }
      length = Number(bigLength);
      offset += 8;
    }

    if (!masked) {
      throw new Error("Client WebSocket frames must be masked.");
    }
    if (length > MAX_WS_MESSAGE_BYTES) {
      throw new Error("WebSocket message is too large.");
    }

    const maskLength = masked ? 4 : 0;
    if (this.buffer.length < offset + maskLength + length) {
      return null;
    }

    const mask = masked ? this.buffer.subarray(offset, offset + 4) : null;
    offset += maskLength;

    const payload = Buffer.from(this.buffer.subarray(offset, offset + length));
    this.buffer = this.buffer.subarray(offset + length);

    if (mask) {
      for (let index = 0; index < payload.length; index += 1) {
        payload[index] ^= mask[index % 4];
      }
    }

    return { fin, opcode, payload };
  }

  handleFrame(frame) {
    // Every frame (including protocol pongs the browser sends automatically)
    // counts as proof of life for the heartbeat.
    this.lastSeenAt = new Date().toISOString();

    if (frame.opcode === 0x8) {
      this.socket.end();
      return;
    }

    if (frame.opcode === 0x9) {
      this.sendFrame(0xA, frame.payload);
      return;
    }

    if (frame.opcode === 0xA) {
      return;
    }

    if (frame.opcode === 0x1) {
      if (frame.fin) {
        this.emit("message", frame.payload.toString("utf8"));
      } else {
        this.fragments = [frame.payload];
      }
      return;
    }

    if (frame.opcode === 0x0) {
      this.fragments.push(frame.payload);
      if (frame.fin) {
        this.emit("message", Buffer.concat(this.fragments).toString("utf8"));
        this.fragments = [];
      }
    }
  }

  sendJson(payload) {
    this.sendText(JSON.stringify(payload));
  }

  sendPing() {
    this.sendFrame(0x9, Buffer.alloc(0));
  }

  sendText(text) {
    this.sendFrame(0x1, Buffer.from(text, "utf8"));
  }

  sendFrame(opcode, payload) {
    const length = payload.length;
    let header;

    if (length < 126) {
      header = Buffer.from([0x80 | opcode, length]);
    } else if (length <= 0xffff) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(length, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(length), 2);
    }

    this.socket.write(Buffer.concat([header, payload]));
  }
}

// Keep the bridge alive through unexpected errors (a crashed hub strands every
// AI client); EADDRINUSE still exits via the server "error" handler above.
process.on("uncaughtException", (error) => {
  console.error("YaviControl bridge uncaught exception:", error?.stack || error);
});
process.on("unhandledRejection", (reason) => {
  console.error("YaviControl bridge unhandled rejection:", reason);
});
