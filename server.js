const express = require("express");
const http = require("http");
const path = require("path");
const crypto = require("crypto");
const { WebSocketServer, WebSocket } = require("ws");

const PORT = Number(process.env.PORT) || 3000;
const HEARTBEAT_INTERVAL_MS = 25000;
const MAX_PAYLOAD_BYTES = 2 * 1024 * 1024;
const SLUG_REGEX = /^[a-zA-Z0-9_-]{3,60}$/;

function generateSlug(prefix) {
  return `${prefix}-${crypto.randomBytes(4).toString("hex")}`;
}

let routes = {
  sender: process.env.SENDER_SLUG || generateSlug("share"),
  receiver: process.env.RECEIVER_SLUG || generateSlug("pay"),
};

let activeApiKey = process.env.SENDER_API_KEY || "";

function isAuthorized(req) {
  return !activeApiKey || req.get("x-sender-key") === activeApiKey;
}

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "16kb" }));

// Block direct requests to any .html file
app.use((req, res, next) => {
  if (/\.html?$/i.test(req.path)) {
    return res.status(404).send("Not found");
  }
  return next();
});

// Serve only non-HTML assets (CSS/JS/icons) from /assets
app.use(
  "/assets",
  express.static(path.join(__dirname, "assets"), {
    etag: true,
    maxAge: "1h",
  }),
);

app.get("/healthz", (_req, res) => {
  res.status(200).json({ status: "ok" });
});

// Read active routes
app.get("/api/routes", (req, res) => {
  if (!isAuthorized(req)) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  return res.json({ routes, keyProtected: Boolean(activeApiKey) });
});

// Update sender/receiver route slugs and optionally rotate or clear the API key at runtime
app.post("/api/routes", (req, res) => {
  if (!isAuthorized(req)) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  const {
    sender,
    receiver,
    randomizeSender = false,
    randomizeReceiver = false,
    newApiKey,
    clearApiKey = false,
  } = req.body || {};

  const nextSender = randomizeSender
    ? generateSlug("share")
    : typeof sender === "string"
      ? sender.trim().replace(/^\/+|\/+$/g, "")
      : routes.sender;

  const nextReceiver = randomizeReceiver
    ? generateSlug("pay")
    : typeof receiver === "string"
      ? receiver.trim().replace(/^\/+|\/+$/g, "")
      : routes.receiver;

  if (!SLUG_REGEX.test(nextSender) || !SLUG_REGEX.test(nextReceiver)) {
    return res.status(400).json({
      error:
        "Routes must be 3-60 characters using letters, numbers, hyphens, or underscores.",
    });
  }

  if (nextSender === nextReceiver) {
    return res.status(400).json({
      error: "Sender and receiver routes must be different.",
    });
  }

  if (clearApiKey) {
    activeApiKey = "";
  } else if (typeof newApiKey === "string" && newApiKey.trim().length > 0) {
    if (newApiKey.trim().length < 4) {
      return res.status(400).json({
        error: "New API key must be at least 4 characters.",
      });
    }
    activeApiKey = newApiKey.trim();
  }

  routes = { sender: nextSender, receiver: nextReceiver };

  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(JSON.stringify({ type: "ROUTES_UPDATED", routes }), {
        binary: false,
      });
    }
  }

  return res.json({
    ok: true,
    routes,
    keyProtected: Boolean(activeApiKey),
  });
});

// Dynamic single-segment page resolver
app.get("/:slug", (req, res) => {
  const { slug } = req.params;

  if (slug === routes.sender) {
    return res.sendFile(path.join(__dirname, "pages", "sender.html"));
  }

  if (slug === routes.receiver) {
    return res.sendFile(path.join(__dirname, "pages", "receiver.html"));
  }

  return res.status(404).send("Not found");
});

const server = http.createServer(app);
const wss = new WebSocketServer({
  server,
  maxPayload: MAX_PAYLOAD_BYTES,
});

function heartbeat() {
  this.isAlive = true;
}

wss.on("connection", (ws) => {
  ws.isAlive = true;
  ws.on("pong", heartbeat);

  ws.on("message", (data, isBinary) => {
    if (!isBinary) return;

    const rawLength = Buffer.isBuffer(data)
      ? data.length
      : Array.isArray(data)
        ? Buffer.concat(data).length
        : data.byteLength;

    if (rawLength === 0 || rawLength > MAX_PAYLOAD_BYTES) return;

    for (const client of wss.clients) {
      if (client !== ws && client.readyState === WebSocket.OPEN) {
        if (client.bufferedAmount < MAX_PAYLOAD_BYTES) {
          client.send(data, { binary: true });
        }
      }
    }
  });

  ws.on("error", () => {});
});

const heartbeatTimer = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, HEARTBEAT_INTERVAL_MS);

wss.on("close", () => {
  clearInterval(heartbeatTimer);
});

function shutdown() {
  clearInterval(heartbeatTimer);
  server.close();
  for (const client of wss.clients) {
    client.close(1001, "Server shutting down");
  }
  wss.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 8000).unref();
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Payment QR Share running on port ${PORT}`);
  console.log(`Initial sender route: /${routes.sender}`);
  console.log(`Initial receiver route: /${routes.receiver}`);
});