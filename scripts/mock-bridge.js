'use strict';

/**
 * Local Mock Minecraft Server Bridge (port 3005)
 * Simulates mc-bridge.js HTTP endpoints:
 *   - POST   /api/mc/start
 *   - POST   /api/mc/stop
 *   - POST   /api/mc/command
 *   - GET    /api/mc/ram
 *   - POST   /api/mc/ram
 *   - GET    /api/mc/whitelist
 *   - POST   /api/mc/whitelist
 *   - DELETE /api/mc/whitelist/:name
 * Plus WebSocket payloads (status, history, log) so the dashboard card can be
 * developed and tested without running a Java Minecraft server.
 */

const fs = require('fs');
const http = require('http');
const os = require('os');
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
} = require('../lib/mc-server-files');
const { parseSizeToBytes, computeUtilizationPercent } = require('../lib/mc-metrics');
const { resolveServerAddressInfo } = require('../lib/mc-network');

const PORT = Number(process.env.MOCK_BRIDGE_PORT) || 3005;

function createMockBridge(port = PORT, options = {}) {
  const serverDir =
    options.serverDir ||
    process.env.MC_SERVER_DIR ||
    fs.mkdtempSync(path.join(os.tmpdir(), 'mc-bridge-mock-'));
  const fetchImpl = options.fetchImpl || global.fetch;

  const runBatPath = path.join(serverDir, 'run.bat');
  const whitelistPath = path.join(serverDir, 'whitelist.json');

  // Seed default run.bat and whitelist.json if absent in the mock directory
  if (!fs.existsSync(runBatPath)) {
    fs.mkdirSync(serverDir, { recursive: true });
    fs.writeFileSync(
      runBatPath,
      `@echo off\r\njava -Xms${DEFAULT_RAM} -Xmx${DEFAULT_RAM} -jar server.jar nogui\r\n`,
      'utf8'
    );
  }
  if (!fs.existsSync(whitelistPath)) {
    fs.writeFileSync(whitelistPath, '[]\n', 'utf8');
  }

  const app = express();
  app.use(cors());
  app.use(express.json());

  let online = false;
  let activeRam = DEFAULT_RAM;
  let mockHeapRatio = 0.34;
  let mockTick = 0;
  let activePlayers = [];
  const MAX_PLAYERS = 20;

  const history = [
    '[08:00:01] [MC-Bridge/INFO]: Minecraft Server Bridge initialized on port ' + port,
    '[08:00:01] [MC-Bridge/INFO]: Vanilla Minecraft Server • Java 26.2 ready.',
  ];

  const server = http.createServer(app);
  const wss = new WebSocketServer({ server });

  function buildPlayersSnapshot() {
    if (!online) {
      return {
        online: false,
        players: [],
        onlineCount: 0,
        maxPlayers: MAX_PLAYERS,
        source: 'offline',
        timestamp: Date.now(),
      };
    }

    const sorted = [...activePlayers].sort((a, b) =>
      a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
    );
    return {
      online: true,
      players: sorted,
      onlineCount: sorted.length,
      maxPlayers: MAX_PLAYERS,
      source: 'mock',
      timestamp: Date.now(),
    };
  }

  function buildMockMemory(ramStr) {
    const maxBytes = parseSizeToBytes(ramStr) || parseSizeToBytes(DEFAULT_RAM);
    if (!online) {
      return {
        available: true,
        online: false,
        pid: null,
        usedBytes: 0,
        committedBytes: 0,
        maxBytes,
        percent: 0,
        source: 'offline',
        gcType: null,
        timestamp: Date.now(),
      };
    }

    // Gentle JVM sawtooth pattern (allocations climbing then GC sweep)
    mockTick += 1;
    const wave = ((mockTick % 12) / 12) * 0.14;
    const ratio = Math.min(0.88, Math.max(0.22, mockHeapRatio + wave));
    const usedBytes = Math.round(maxBytes * ratio);
    const committedBytes = Math.min(maxBytes, Math.round(maxBytes * Math.min(0.95, ratio + 0.16)));

    return {
      available: true,
      online: true,
      pid: process.pid,
      usedBytes,
      committedBytes,
      maxBytes,
      percent: computeUtilizationPercent(usedBytes, maxBytes),
      source: 'jvm-heap',
      gcType: 'G1GC',
      timestamp: Date.now(),
    };
  }

  function broadcast(payload) {
    const serialized = JSON.stringify(payload);
    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(serialized);
      }
    }
  }

  const metricsInterval = setInterval(async () => {
    if (!online) return;
    const ram = await readRamFromRunBat(runBatPath, activeRam);
    activeRam = ram;
    broadcast({ type: 'metrics', memory: buildMockMemory(ram) });
  }, options.metricsIntervalMs || 2000);
  if (typeof metricsInterval.unref === 'function') {
    metricsInterval.unref();
  }
  server.on('close', () => clearInterval(metricsInterval));

  function pushLog(line, stream = 'stdout') {
    history.push(line);
    if (history.length > 500) history.shift();
    broadcast({ type: 'log', line, stream });
  }

  function timestamp() {
    const now = new Date();
    return now.toTimeString().slice(0, 8);
  }

  function pipeStdinCommand(command) {
    if (!online) return false;
    pushLog(`> ${command}`);
    const lower = command.toLowerCase();
    if (lower === 'whitelist reload') {
      pushLog(`[${timestamp()}] [Server thread/INFO]: Reloaded the whitelist`);
    } else if (lower === 'list') {
      const names = activePlayers.map((p) => p.name).join(', ');
      pushLog(
        `[${timestamp()}] [Server thread/INFO]: There are ${activePlayers.length} of a max of ${MAX_PLAYERS} players online:${names ? ` ${names}` : ''}`
      );
    } else if (lower.startsWith('mock-join ')) {
      const playerName = command.slice(10).trim();
      if (playerName && !activePlayers.some((p) => p.name.toLowerCase() === playerName.toLowerCase())) {
        activePlayers.push({ name: playerName });
        pushLog(`[${timestamp()}] [Server thread/INFO]: ${playerName} joined the game`);
        broadcast({ type: 'players', ...buildPlayersSnapshot() });
      }
    } else if (lower.startsWith('mock-leave ') || lower.startsWith('kick ')) {
      const rawName = lower.startsWith('mock-leave ') ? command.slice(11).trim() : command.slice(5).trim().split(/\s+/)[0];
      const idx = activePlayers.findIndex((p) => p.name.toLowerCase() === rawName.toLowerCase());
      if (idx !== -1) {
        const [removed] = activePlayers.splice(idx, 1);
        pushLog(`[${timestamp()}] [Server thread/INFO]: ${removed.name} left the game`);
        broadcast({ type: 'players', ...buildPlayersSnapshot() });
      }
    } else if (lower.startsWith('say ')) {
      pushLog(`[${timestamp()}] [Server thread/INFO]: [Server] ${command.slice(4)}`);
    } else if (lower === 'warn-test') {
      pushLog(`[${timestamp()}] [Server thread/WARN]: Can't keep up! Is the server overloaded?`);
    } else if (lower === 'err-test') {
      pushLog(`[${timestamp()}] [Server thread/ERROR]: Simulated stderr error line`, 'stderr');
    } else {
      pushLog(`[${timestamp()}] [Server thread/INFO]: Executed command "${command}"`);
    }
    return true;
  }

  wss.on('connection', async (ws) => {
    const ram = await readRamFromRunBat(runBatPath, DEFAULT_RAM);
    activeRam = ram;
    ws.send(JSON.stringify({ type: 'status', status: online ? 'online' : 'offline', online }));
    ws.send(JSON.stringify({ type: 'metrics', memory: buildMockMemory(ram) }));
    ws.send(JSON.stringify({ type: 'players', ...buildPlayersSnapshot() }));
    ws.send(JSON.stringify({ type: 'history', lines: history }));
  });

  app.post('/api/mc/start', async (_req, res) => {
    if (online) {
      return res.status(409).json({ ok: false, error: 'Server is already online.' });
    }
    const ram = await readRamFromRunBat(runBatPath, DEFAULT_RAM);
    activeRam = ram;
    online = true;
    mockHeapRatio = 0.34;
    mockTick = 0;
    activePlayers = [
      { name: 'Steve', uuid: '8667ba71-b85a-4004-af54-457a9734eed7' },
      { name: 'Alex', uuid: 'ec561538-f3fd-461d-aff5-086b22154bce' },
    ];
    broadcast({ type: 'status', status: 'online', online: true });
    broadcast({ type: 'metrics', memory: buildMockMemory(ram) });
    pushLog(`[${timestamp()}] [MC-Bridge/INFO]: Launching run.bat with -Xms${ram} -Xmx${ram}`);
    pushLog(`[${timestamp()}] [Server thread/INFO]: Starting Vanilla Minecraft Server (Java 26.2)`);
    pushLog(`[${timestamp()}] [Server thread/INFO]: Loading properties and preparing level "world"`);
    pushLog(`[${timestamp()}] [Server thread/INFO]: Done (1.42s)! For help, type "help"`);
    pushLog(`[${timestamp()}] [Server thread/INFO]: Steve joined the game`);
    pushLog(`[${timestamp()}] [Server thread/INFO]: Alex joined the game`);
    broadcast({ type: 'players', ...buildPlayersSnapshot() });
    return res.json({ ok: true, status: 'online', ram, message: 'Minecraft server started.' });
  });

  app.post('/api/mc/stop', async (_req, res) => {
    if (!online) {
      return res.status(409).json({ ok: false, error: 'Server is already offline.' });
    }
    const ram = await readRamFromRunBat(runBatPath, activeRam);
    pushLog(`[${timestamp()}] [Server thread/INFO]: Stopping the server`);
    pushLog(`[${timestamp()}] [Server thread/INFO]: Saving worlds and chunks for level 'world'`);
    online = false;
    activePlayers = [];
    broadcast({ type: 'status', status: 'offline', online: false });
    broadcast({ type: 'metrics', memory: buildMockMemory(ram) });
    broadcast({ type: 'players', ...buildPlayersSnapshot() });
    pushLog(`[${timestamp()}] [MC-Bridge/INFO]: Minecraft process exited cleanly (code 0).`);
    return res.json({ ok: true, status: 'offline', message: 'Minecraft server stopped gracefully.' });
  });

  app.post('/api/mc/command', (req, res) => {
    const command = typeof req.body?.command === 'string' ? req.body.command.trim() : '';
    if (!command) {
      return res.status(400).json({ ok: false, error: 'Command is required.' });
    }
    if (!online) {
      return res.status(409).json({ ok: false, error: 'Cannot run command while server is offline.' });
    }
    pipeStdinCommand(command);
    return res.json({ ok: true, command });
  });

  // Server connection info endpoint (auto-detects host LAN IP & port)
  app.get('/api/mc/info', async (_req, res) => {
    try {
      const info = await resolveServerAddressInfo({
        envAddress: options.serverAddress || process.env.MC_SERVER_ADDRESS || '',
        envHost: process.env.MC_SERVER_HOST || '',
        envPort: options.mcPort || process.env.MC_SERVER_PORT || 0,
        serverDir,
      });
      return res.json({
        ok: true,
        ...info,
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // Active players endpoint
  app.get('/api/mc/players', (_req, res) => {
    return res.json({
      ok: true,
      ...buildPlayersSnapshot(),
    });
  });

  // Live Minecraft RAM utilization metrics
  app.get('/api/mc/metrics', async (_req, res) => {
    try {
      const ram = await readRamFromRunBat(runBatPath, DEFAULT_RAM);
      activeRam = ram;
      return res.json({
        ok: true,
        online,
        ram,
        memory: buildMockMemory(ram),
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // Dynamic RAM Allocation endpoints
  app.get('/api/mc/ram', async (_req, res) => {
    try {
      const ram = await readRamFromRunBat(runBatPath, DEFAULT_RAM);
      activeRam = ram;
      return res.json({ ok: true, ram, options: ALLOWED_RAM_OPTIONS });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/mc/ram', async (req, res) => {
    if (online) {
      return res.status(400).json({
        ok: false,
        error: 'Cannot change RAM allocation while the server is online. Stop the server first.',
      });
    }
    try {
      const updatedRam = await updateRamInRunBat(runBatPath, req.body?.ram);
      activeRam = updatedRam;
      broadcast({ type: 'ram', ram: updatedRam });
      broadcast({ type: 'metrics', memory: buildMockMemory(updatedRam) });
      pushLog(`[${timestamp()}] [MC-Bridge/INFO]: Updated run.bat memory flags to -Xms${updatedRam} -Xmx${updatedRam}`);
      return res.json({ ok: true, ram: updatedRam, message: `RAM updated to ${updatedRam}` });
    } catch (err) {
      return res.status(err.statusCode || 500).json({ ok: false, error: err.message });
    }
  });

  // Whitelist Management endpoints
  app.get('/api/mc/whitelist', async (_req, res) => {
    try {
      const whitelist = await readWhitelist(whitelistPath);
      return res.json({ ok: true, whitelist });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/mc/whitelist', async (req, res) => {
    try {
      const { player, whitelist } = await addWhitelistPlayer(
        whitelistPath,
        req.body?.username,
        fetchImpl
      );
      const reloaded = pipeStdinCommand('whitelist reload');
      return res.status(201).json({
        ok: true,
        player,
        whitelist,
        reloaded,
        message: reloaded
          ? `Added ${player.name} and reloaded whitelist.`
          : `Added ${player.name} to whitelist.`,
      });
    } catch (err) {
      return res.status(err.statusCode || 500).json({ ok: false, error: err.message });
    }
  });

  app.delete('/api/mc/whitelist/:name', async (req, res) => {
    try {
      const { removed, whitelist } = await removeWhitelistPlayer(whitelistPath, req.params.name);
      const reloaded = pipeStdinCommand('whitelist reload');
      return res.json({
        ok: true,
        removed,
        whitelist,
        reloaded,
        message: reloaded
          ? `Removed ${removed.name} and reloaded whitelist.`
          : `Removed ${removed.name} from whitelist.`,
      });
    } catch (err) {
      return res.status(err.statusCode || 500).json({ ok: false, error: err.message });
    }
  });

  return { app, server, wss, serverDir, runBatPath, whitelistPath };
}

if (require.main === module) {
  const { server, serverDir } = createMockBridge(PORT);
  server.listen(PORT, () => {
    console.log(`[Mock MC-Bridge] Listening on http://localhost:${PORT} (WS: ws://localhost:${PORT})`);
    console.log(`[Mock MC-Bridge] Mock server files: ${serverDir}`);
  });
}

module.exports = { createMockBridge };
