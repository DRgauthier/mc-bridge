'use strict';

require('dotenv').config();

const http = require('http');
const https = require('https');
const path = require('path');
const express = require('express');
const cors = require('cors');
const { WebSocketServer, WebSocket } = require('ws');
const {
  ALLOWED_RAM_OPTIONS,
  DEFAULT_RAM,
  readRamFromRunBat,
  updateRamInRunBat,
  readWhitelist,
  addWhitelistPlayer,
  removeWhitelistPlayer,
} = require('./lib/mc-server-files');
const { createMemorySampler } = require('./lib/mc-metrics');
const {
  DEFAULT_MC_HOST,
  DEFAULT_MC_PORT,
  createPlayerTracker,
  createPlayerSampler,
} = require('./lib/mc-players');
const { resolveServerAddressInfo } = require('./lib/mc-network');

const PORT = Number(process.env.PORT) || 3006;
const BRIDGE_URL = (process.env.BRIDGE_URL || 'http://localhost:3005').replace(/\/+$/, '');
const MC_SERVER_DIR = process.env.MC_SERVER_DIR ? path.resolve(process.env.MC_SERVER_DIR) : '';
const parsedBridge = new URL(BRIDGE_URL);
const BRIDGE_WS_URL = `${parsedBridge.protocol === 'https:' ? 'wss:' : 'ws:'}//${parsedBridge.host}`;
const BRIDGE_IS_LOCAL = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(parsedBridge.hostname);
const MC_SERVER_ADDRESS = (process.env.MC_SERVER_ADDRESS || '').trim();
const MC_SERVER_HOST = (
  process.env.MC_SERVER_HOST ||
  (BRIDGE_IS_LOCAL ? DEFAULT_MC_HOST : parsedBridge.hostname)
).trim();
const MC_SERVER_PORT = Number(process.env.MC_SERVER_PORT) || 0;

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
    localFileManagement: Boolean(MC_SERVER_DIR),
  });
});

// ---------------------------------------------------------------------------
// Optional Direct File Management (when MC_SERVER_DIR is set in .env)
// When unset, /api/mc/ram and /api/mc/whitelist proxy directly to BRIDGE_URL.
// ---------------------------------------------------------------------------

let trackedBridgeOnline = false;
let trackedBridgeOnlineKnown = false;
let trackedBridgeRam = DEFAULT_RAM;
const localPlayerTracker = createPlayerTracker();

function trackBridgeStatusFromMessage(raw) {
  try {
    const payload = JSON.parse(raw.toString());
    if (!payload || typeof payload !== 'object') return;
    if (typeof payload.online === 'boolean') {
      trackedBridgeOnline = payload.online;
      trackedBridgeOnlineKnown = true;
      if (!payload.online) localPlayerTracker.clear();
    } else if (typeof payload.running === 'boolean') {
      trackedBridgeOnline = payload.running;
      trackedBridgeOnlineKnown = true;
      if (!payload.running) localPlayerTracker.clear();
    } else if (typeof payload.status === 'string') {
      const s = payload.status.toLowerCase();
      if (s === 'online' || s === 'running') {
        trackedBridgeOnline = true;
        trackedBridgeOnlineKnown = true;
      }
      if (s === 'offline' || s === 'stopped') {
        trackedBridgeOnline = false;
        trackedBridgeOnlineKnown = true;
        localPlayerTracker.clear();
      }
    }
    if (typeof payload.ram === 'string' && payload.ram.trim()) {
      trackedBridgeRam = payload.ram.trim().toUpperCase();
    }

    const type = typeof payload.type === 'string' ? payload.type.toLowerCase() : '';
    if (type === 'history' || type === 'init') {
      const rawHistory = payload.lines ?? payload.history ?? payload.logs;
      if (Array.isArray(rawHistory)) {
        localPlayerTracker.processHistory(rawHistory);
      }
    } else if (type === 'log' || type === 'stdout') {
      const line = payload.line ?? payload.message ?? payload.text ?? payload.data ?? '';
      if (typeof line === 'string' && line) {
        localPlayerTracker.processLine(line);
      }
    } else if (type === 'players' && Array.isArray(payload.players)) {
      localPlayerTracker.applyServerPing({
        onlineCount: Number.isFinite(Number(payload.onlineCount))
          ? Number(payload.onlineCount)
          : payload.players.length,
        maxPlayers: Number.isFinite(Number(payload.maxPlayers))
          ? Number(payload.maxPlayers)
          : null,
        sample: payload.players.map((p) =>
          typeof p === 'string' ? { name: p, uuid: null } : { name: p?.name || '', uuid: p?.uuid || null }
        ),
      });
    }
  } catch (_err) {
    // Ignore non-JSON frames
  }
}

async function tryReloadWhitelistOnBridge() {
  if (!trackedBridgeOnline) return false;
  try {
    const res = await fetch(`${BRIDGE_URL}/api/mc/command`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ command: 'whitelist reload' }),
    });
    return res.ok;
  } catch (_err) {
    return false;
  }
}

const localMemorySampler = createMemorySampler(() => ({
  serverDir: MC_SERVER_DIR,
  runBatPath: MC_SERVER_DIR ? path.join(MC_SERVER_DIR, 'run.bat') : '',
  fallbackMaxRam: trackedBridgeRam,
  online: trackedBridgeOnlineKnown ? trackedBridgeOnline : null,
}));

const localPlayerSampler = createPlayerSampler(() => ({
  host: MC_SERVER_HOST,
  port: MC_SERVER_PORT || (MC_SERVER_DIR ? 0 : DEFAULT_MC_PORT),
  serverDir: MC_SERVER_DIR,
  online: trackedBridgeOnlineKnown ? trackedBridgeOnline : null,
  tracker: localPlayerTracker,
}));

// ---------------------------------------------------------------------------
// Minecraft RAM Utilization Metrics (/api/mc/metrics)
// Proxies to BRIDGE_URL/api/mc/metrics first; falls back to probing the local
// Minecraft Java process if BRIDGE_URL is local and does not yet implement it.
// ---------------------------------------------------------------------------

app.get('/api/mc/metrics', async (_req, res) => {
  try {
    const upstreamRes = await fetch(`${BRIDGE_URL}/api/mc/metrics`, {
      method: 'GET',
      signal: AbortSignal.timeout(4000),
    });

    if (upstreamRes.ok) {
      const data = await upstreamRes.json();
      if (data && typeof data === 'object' && data.memory) {
        if (typeof data.ram === 'string' && data.ram.trim()) {
          trackedBridgeRam = data.ram.trim().toUpperCase();
        }
        return res.json(data);
      }
    }

    if (upstreamRes.status !== 404 && upstreamRes.status !== 501 && !BRIDGE_IS_LOCAL && !MC_SERVER_DIR) {
      return res.status(upstreamRes.status).json({
        ok: false,
        error: `Bridge metrics endpoint returned HTTP ${upstreamRes.status}`,
      });
    }
  } catch (_err) {
    if (!BRIDGE_IS_LOCAL && !MC_SERVER_DIR) {
      return res.status(502).json({
        ok: false,
        error: `Unable to reach Minecraft Server Bridge at ${BRIDGE_URL}`,
      });
    }
  }

  if (BRIDGE_IS_LOCAL || MC_SERVER_DIR) {
    try {
      // Refresh configured RAM from bridge if MC_SERVER_DIR is not set
      if (!MC_SERVER_DIR) {
        try {
          const ramRes = await fetch(`${BRIDGE_URL}/api/mc/ram`, {
            method: 'GET',
            signal: AbortSignal.timeout(2000),
          });
          if (ramRes.ok) {
            const ramData = await ramRes.json();
            if (typeof ramData?.ram === 'string' && ramData.ram.trim()) {
              trackedBridgeRam = ramData.ram.trim().toUpperCase();
            }
          }
        } catch (_ramErr) {
          // Use last known trackedBridgeRam
        }
      }

      const memory = await localMemorySampler();
      return res.json({
        ok: true,
        online: Boolean(memory.online),
        ram: trackedBridgeRam,
        memory,
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  }

  return res.status(404).json({ ok: false, error: 'Metrics endpoint not available on bridge.' });
});

// ---------------------------------------------------------------------------
// Active Minecraft Players (/api/mc/players)
// Proxies to BRIDGE_URL/api/mc/players first; falls back to Minecraft Server
// List Ping (SLP) + tracked console join/leave/list events if unavailable.
// ---------------------------------------------------------------------------

app.get('/api/mc/players', async (_req, res) => {
  try {
    const upstreamRes = await fetch(`${BRIDGE_URL}/api/mc/players`, {
      method: 'GET',
      signal: AbortSignal.timeout(4000),
    });

    if (upstreamRes.ok) {
      const data = await upstreamRes.json();
      if (data && typeof data === 'object' && Array.isArray(data.players)) {
        return res.json(data);
      }
    }

    if (upstreamRes.status !== 404 && upstreamRes.status !== 501 && !BRIDGE_IS_LOCAL && !MC_SERVER_DIR) {
      return res.status(upstreamRes.status).json({
        ok: false,
        error: `Bridge players endpoint returned HTTP ${upstreamRes.status}`,
      });
    }
  } catch (_err) {
    if (!BRIDGE_IS_LOCAL && !MC_SERVER_DIR) {
      return res.status(502).json({
        ok: false,
        error: `Unable to reach Minecraft Server Bridge at ${BRIDGE_URL}`,
      });
    }
  }

  try {
    const snapshot = await localPlayerSampler({ force: true });
    return res.json({
      ok: true,
      ...snapshot,
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// ---------------------------------------------------------------------------
// Server Connection Info (/api/mc/info)
// Dynamically queries the Minecraft server computer (bridge /api/mc/info) or
// auto-detects this host's LAN IPv4 + Minecraft port so no IP is hardcoded.
// ---------------------------------------------------------------------------

app.get('/api/mc/info', async (_req, res) => {
  if (MC_SERVER_ADDRESS) {
    const info = await resolveServerAddressInfo({
      envAddress: MC_SERVER_ADDRESS,
      envPort: MC_SERVER_PORT,
      serverDir: MC_SERVER_DIR,
    });
    return res.json({ ok: true, ...info });
  }

  try {
    const upstreamRes = await fetch(`${BRIDGE_URL}/api/mc/info`, {
      method: 'GET',
      signal: AbortSignal.timeout(3000),
    });

    if (upstreamRes.ok) {
      const data = await upstreamRes.json();
      if (data && typeof data === 'object' && typeof data.serverAddress === 'string' && data.serverAddress.trim()) {
        return res.json(data);
      }
    }
  } catch (_err) {
    // Fall back to local LAN IP / bridge host detection below
  }

  try {
    const info = await resolveServerAddressInfo({
      envHost: BRIDGE_IS_LOCAL ? (process.env.MC_SERVER_HOST || '') : parsedBridge.hostname,
      envPort: MC_SERVER_PORT,
      serverDir: MC_SERVER_DIR,
    });
    return res.json({ ok: true, ...info });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

if (MC_SERVER_DIR) {
  const runBatPath = path.join(MC_SERVER_DIR, 'run.bat');
  const whitelistPath = path.join(MC_SERVER_DIR, 'whitelist.json');
  const jsonParser = express.json();

  app.get('/api/mc/ram', async (_req, res) => {
    try {
      const ram = await readRamFromRunBat(runBatPath, DEFAULT_RAM);
      trackedBridgeRam = ram;
      res.json({ ok: true, ram, options: ALLOWED_RAM_OPTIONS });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/mc/ram', jsonParser, async (req, res) => {
    if (trackedBridgeOnline) {
      return res.status(400).json({
        ok: false,
        error: 'Cannot change RAM allocation while the server is online. Stop the server first.',
      });
    }
    try {
      const ram = await updateRamInRunBat(runBatPath, req.body?.ram);
      trackedBridgeRam = ram;
      res.json({ ok: true, ram, message: `RAM updated to ${ram}` });
    } catch (err) {
      res.status(err.statusCode || 500).json({ ok: false, error: err.message });
    }
  });

  app.get('/api/mc/whitelist', async (_req, res) => {
    try {
      const whitelist = await readWhitelist(whitelistPath);
      res.json({ ok: true, whitelist });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/mc/whitelist', jsonParser, async (req, res) => {
    try {
      const { player, whitelist } = await addWhitelistPlayer(whitelistPath, req.body?.username);
      const reloaded = await tryReloadWhitelistOnBridge();
      res.status(201).json({
        ok: true,
        player,
        whitelist,
        reloaded,
        message: reloaded
          ? `Added ${player.name} and reloaded whitelist.`
          : `Added ${player.name} to whitelist.`,
      });
    } catch (err) {
      res.status(err.statusCode || 500).json({ ok: false, error: err.message });
    }
  });

  app.delete('/api/mc/whitelist/:name', async (req, res) => {
    try {
      const { removed, whitelist } = await removeWhitelistPlayer(whitelistPath, req.params.name);
      const reloaded = await tryReloadWhitelistOnBridge();
      res.json({
        ok: true,
        removed,
        whitelist,
        reloaded,
        message: reloaded
          ? `Removed ${removed.name} and reloaded whitelist.`
          : `Removed ${removed.name} from whitelist.`,
      });
    } catch (err) {
      res.status(err.statusCode || 500).json({ ok: false, error: err.message });
    }
  });
}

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

  if (req.readableEnded || ['GET', 'HEAD', 'DELETE'].includes(req.method)) {
    proxyReq.end();
  } else {
    req.pipe(proxyReq);
  }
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
      if (!isBinary) {
        trackBridgeStatusFromMessage(data);
      }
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
    if (MC_SERVER_DIR) {
      console.log(`[MC Bridge UI] Direct run.bat & whitelist.json dir: ${MC_SERVER_DIR}`);
    }
  });
}

module.exports = { app, server, PORT, BRIDGE_URL };
