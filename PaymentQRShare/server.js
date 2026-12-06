const express = require('express');
const http = require('http');
const path = require('path');
const { WebSocketServer, WebSocket } = require('ws');

const PORT = Number(process.env.PORT) || 3000;
const HEARTBEAT_INTERVAL_MS = 25000;
const MAX_PAYLOAD_BYTES = 2 * 1024 * 1024;

const app = express();
app.disable('x-powered-by');

app.get('/healthz', (_req, res) => {
  res.status(200).json({ status: 'ok' });
});

app.get('/pay', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'receiver.html'));
});

app.get('/share', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'sender.html'));
});

app.use(express.static(path.join(__dirname, 'public'), {
  etag: true,
  maxAge: '1h'
}));

const server = http.createServer(app);
const wss = new WebSocketServer({
  server,
  maxPayload: MAX_PAYLOAD_BYTES
});

function heartbeat() {
  this.isAlive = true;
}

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', heartbeat);

  ws.on('message', (data, isBinary) => {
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

  ws.on('error', () => {});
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

wss.on('close', () => {
  clearInterval(heartbeatTimer);
});

function shutdown() {
  clearInterval(heartbeatTimer);
  server.close();
  for (const client of wss.clients) {
    client.close(1001, 'Server shutting down');
  }
  wss.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 8000).unref();
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Payment QR Share running on port ${PORT}`);
});
