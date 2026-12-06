'use strict';

require('dotenv').config();

const http = require('http');
const https = require('https');
const path = require('path');
const express = require('express');
const cors = require('cors');
const { WebSocketServer, WebSocket } = require('ws');

const PORT = Number(process.env.PORT) || 3006;
const BRIDGE_URL = (process.env.BRIDGE_URL || 'http://localhost:3005').replace(/\/+$/, '');
const parsedBridge = new URL(BRIDGE_URL);
const BRIDGE_WS_URL = `${parsedBridge.protocol === 'https:' ? 'wss:' : 'ws:'}//${parsedBridge.host}`;

const app = express();
app.set('trust proxy', true);
app.use(cors());
app.use(express.static(path.join(__dirname, 'public')));

// ---------------------------------------------------------------------------
// Health Check
// ---------------------------------------------------------------------------

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'rg-family-mc-bridge-ui',
    bridgeUrl: BRIDGE_URL,
  });
});

// ---------------------------------------------------------------------------
// HTTP Proxy: /api/mc/* -> BRIDGE_URL/api/mc/*
// ---------------------------------------------------------------------------

app.use('/api/mc', (req, res) => {
  const targetUrl = new URL(req.originalUrl, BRIDGE_URL);
  const transport = targetUrl.protocol === 'https:' ? https : http;

  const headers = { ...req.headers, host: targetUrl.host };
  delete headers['content-length'];

  const proxyReq = transport.request(
    {
      protocol: targetUrl.protocol,
      hostname: targetUrl.hostname,
      port: targetUrl.port || (targetUrl.protocol === 'https:' ? 443 : 80),
      path: `${targetUrl.pathname}${targetUrl.search}`,
      method: req.method,
      headers,
      timeout: 15000,
    },
    (proxyRes) => {
      res.status(proxyRes.statusCode || 502);
      for (const [key, value] of Object.entries(proxyRes.headers)) {
        if (value !== undefined && key.toLowerCase() !== 'transfer-encoding') {
          res.setHeader(key, value);
        }
      }
      proxyRes.pipe(res);
    }
  );

  proxyReq.on('timeout', () => {
    proxyReq.destroy(new Error('Bridge request timed out'));
  });

  proxyReq.on('error', (err) => {
    if (!res.headersSent) {
      res.status(502).json({
        ok: false,
        error: `Unable to reach Minecraft Server Bridge at ${BRIDGE_URL}: ${err.message}`,
      });
    }
  });

  req.pipe(proxyReq);
});

// ---------------------------------------------------------------------------
// HTTP Server & WebSocket Proxy (/ws/mc -> ws://localhost:3005)
// ---------------------------------------------------------------------------

const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  const reqPath = new URL(req.url, `http://${req.headers.host || 'localhost'}`).pathname;
  if (reqPath !== '/ws/mc' && reqPath !== '/') {
    socket.destroy();
    return;
  }

  wss.handleUpgrade(req, socket, head, (clientWs) => {
    const upstreamWs = new WebSocket(BRIDGE_WS_URL);
    const pendingClientMessages = [];

    upstreamWs.on('open', () => {
      while (pendingClientMessages.length > 0 && upstreamWs.readyState === WebSocket.OPEN) {
        const { data, isBinary } = pendingClientMessages.shift();
        upstreamWs.send(data, { binary: isBinary });
      }
    });

    upstreamWs.on('message', (data, isBinary) => {
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(data, { binary: isBinary });
      }
    });

    clientWs.on('message', (data, isBinary) => {
      if (upstreamWs.readyState === WebSocket.OPEN) {
        upstreamWs.send(data, { binary: isBinary });
      } else if (upstreamWs.readyState === WebSocket.CONNECTING) {
        pendingClientMessages.push({ data, isBinary });
      }
    });

    const closePair = (code = 1000, reason = '') => {
      const safeCode = code >= 1000 && code <= 4999 && code !== 1005 && code !== 1006 ? code : 1000;
      if (clientWs.readyState === WebSocket.OPEN || clientWs.readyState === WebSocket.CONNECTING) {
        clientWs.close(safeCode, reason);
      }
      if (upstreamWs.readyState === WebSocket.OPEN || upstreamWs.readyState === WebSocket.CONNECTING) {
        upstreamWs.close(safeCode, reason);
      }
    };

    upstreamWs.on('close', (code, reason) => {
      closePair(code, reason ? reason.toString() : '');
    });

    upstreamWs.on('error', () => {
      closePair(1011, 'Bridge WebSocket unavailable');
    });

    clientWs.on('close', (code, reason) => {
      closePair(code, reason ? reason.toString() : '');
    });

    clientWs.on('error', () => {
      closePair(1011, 'Client WebSocket error');
    });
  });
});

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`[MC Bridge UI] Dashboard listening on http://localhost:${PORT}`);
    console.log(`[MC Bridge UI] Proxying /api/mc/* and /ws/mc -> ${BRIDGE_URL}`);
  });
}

module.exports = { app, server, PORT, BRIDGE_URL };
