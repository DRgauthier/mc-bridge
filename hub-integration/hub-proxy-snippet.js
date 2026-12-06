'use strict';

/**
 * Drop-in Express HTTP + WebSocket proxy for the RG Family Hub server.js.
 *
 * Enables remote HTTPS/WSS visitors on https://rgfamily.app to control the
 * local Minecraft Server Bridge running on http://localhost:3005 without
 * mixed-content or CORS issues.
 *
 * Usage in your hub's server.js:
 *
 *   const http = require('http');
 *   const express = require('express');
 *   const { attachMcBridgeProxy } = require('./hub-proxy-snippet');
 *
 *   const app = express();
 *   const server = http.createServer(app);
 *   attachMcBridgeProxy(app, server, process.env.MC_BRIDGE_URL || 'http://localhost:3005');
 *   server.listen(PORT);
 *
 * Note: Mount attachMcBridgeProxy BEFORE express.json() if you want raw
 * request body streaming, or ensure /api/mc runs before body parsers.
 * Requires the `ws` package (`npm install ws`) in your hub server.
 */

const http = require('http');
const https = require('https');
const { WebSocketServer, WebSocket } = require('ws');

function attachMcBridgeProxy(app, httpServer, bridgeUrl = 'http://localhost:3005', wsMountPath = '/ws/mc') {
  const normalizedBase = bridgeUrl.replace(/\/+$/, '');
  const parsed = new URL(normalizedBase);
  const bridgeWsUrl = `${parsed.protocol === 'https:' ? 'wss:' : 'ws:'}//${parsed.host}`;

  // 1. Proxy HTTP /api/mc/* -> http://localhost:3005/api/mc/*
  app.use('/api/mc', (req, res) => {
    const targetUrl = new URL(req.originalUrl, normalizedBase);
    const transport = targetUrl.protocol === 'https:' ? https : http;
    const headers = { ...req.headers, host: targetUrl.host };
    delete headers['content-length'];

    const hasParsedBody = req.body && Object.keys(req.body).length > 0;
    const serializedBody = hasParsedBody ? JSON.stringify(req.body) : null;
    if (serializedBody) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = Buffer.byteLength(serializedBody);
    }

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

    proxyReq.on('timeout', () => proxyReq.destroy(new Error('Bridge request timed out')));
    proxyReq.on('error', (err) => {
      if (!res.headersSent) {
        res.status(502).json({
          ok: false,
          error: `Unable to reach Minecraft Server Bridge at ${normalizedBase}: ${err.message}`,
        });
      }
    });

    if (serializedBody) {
      proxyReq.end(serializedBody);
    } else if (req.readableEnded || ['GET', 'HEAD', 'DELETE'].includes(req.method)) {
      proxyReq.end();
    } else {
      req.pipe(proxyReq);
    }
  });

  // 2. Proxy WebSocket ws(s)://<hub-host>/ws/mc -> ws://localhost:3005
  const wss = new WebSocketServer({ noServer: true });

  httpServer.on('upgrade', (req, socket, head) => {
    const reqPath = new URL(req.url, `http://${req.headers.host || 'localhost'}`).pathname;
    if (reqPath !== wsMountPath) {
      return; // Leave other WebSocket paths (if any) untouched
    }

    wss.handleUpgrade(req, socket, head, (clientWs) => {
      const upstreamWs = new WebSocket(bridgeWsUrl);

      upstreamWs.on('message', (data, isBinary) => {
        if (clientWs.readyState === WebSocket.OPEN) {
          clientWs.send(data, { binary: isBinary });
        }
      });

      clientWs.on('message', (data, isBinary) => {
        if (upstreamWs.readyState === WebSocket.OPEN) {
          upstreamWs.send(data, { binary: isBinary });
        }
      });

      const closePair = (code = 1000) => {
        const safeCode = code >= 1000 && code <= 4999 && code !== 1005 && code !== 1006 ? code : 1000;
        if (clientWs.readyState <= WebSocket.OPEN) clientWs.close(safeCode);
        if (upstreamWs.readyState <= WebSocket.OPEN) upstreamWs.close(safeCode);
      };

      upstreamWs.on('close', closePair);
      upstreamWs.on('error', () => closePair(1011));
      clientWs.on('close', closePair);
      clientWs.on('error', () => closePair(1011));
    });
  });

  return wss;
}

module.exports = { attachMcBridgeProxy };
