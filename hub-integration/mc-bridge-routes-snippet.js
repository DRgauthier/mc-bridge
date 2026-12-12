'use strict';

/**
 * Drop-in RAM & Whitelist routes for your local mc-bridge.js (port 3005).
 *
 * Usage inside Documents/rgfamily_web/Minecraft Server Bridge/mc-bridge.js:
 *
 *   const { attachMcManagementRoutes, startMetricsBroadcast } = require('./mc-bridge-routes-snippet');
 *
 *   attachMcManagementRoutes(app, {
 *     serverDir: MC_SERVER_DIR,           // Folder containing run.bat & whitelist.json
 *     isOnline: () => Boolean(mcProcess), // Returns true when Minecraft is running
 *     getProcessPid: () => mcProcess?.pid || null, // Optional: spawned run.bat or java PID
 *     sendStdin: (cmd) => {
 *       if (mcProcess && mcProcess.stdin && !mcProcess.stdin.destroyed) {
 *         mcProcess.stdin.write(`${cmd}\n`);
 *         return true;
 *       }
 *       return false;
 *     },
 *   });
 *
 *   // Optional: push live Minecraft RAM telemetry over WebSocket every 3 seconds
 *   startMetricsBroadcast({
 *     broadcast,
 *     serverDir: MC_SERVER_DIR,
 *     isOnline: () => Boolean(mcProcess),
 *     getProcessPid: () => mcProcess?.pid || null,
 *   });
 */

const path = require('path');
const {
  ALLOWED_RAM_OPTIONS,
  DEFAULT_RAM,
  readRamFromRunBat,
  updateRamInRunBat,
  readWhitelist,
  addWhitelistPlayer,
  removeWhitelistPlayer,
} = require('../lib/mc-server-files');
const { createMemorySampler } = require('../lib/mc-metrics');
const {
  DEFAULT_MC_HOST,
  DEFAULT_MC_PORT,
  createPlayerTracker,
  createPlayerSampler,
} = require('../lib/mc-players');
const { resolveServerAddressInfo } = require('../lib/mc-network');

function attachMcManagementRoutes(
  app,
  {
    serverDir,
    isOnline,
    getProcessPid,
    getProcess,
    sendStdin,
    serverAddress = process.env.MC_SERVER_ADDRESS || '',
    mcHost = DEFAULT_MC_HOST,
    mcPort = 0,
    playerTracker = createPlayerTracker(),
    fetchImpl = global.fetch,
  }
) {
  if (!serverDir) {
    throw new Error('attachMcManagementRoutes requires options.serverDir');
  }

  const runBatPath = path.join(serverDir, 'run.bat');
  const whitelistPath = path.join(serverDir, 'whitelist.json');

  const checkOnline = () => Boolean(typeof isOnline === 'function' ? isOnline() : false);
  const resolvePid = () => {
    if (typeof getProcessPid === 'function') return getProcessPid() || null;
    if (typeof getProcess === 'function') return getProcess()?.pid || null;
    return null;
  };
  const reloadWhitelistIfOnline = () => {
    if (!checkOnline() || typeof sendStdin !== 'function') return false;
    return Boolean(sendStdin('whitelist reload'));
  };

  const sampleMemory = createMemorySampler(() => ({
    pid: resolvePid(),
    serverDir,
    runBatPath,
    online: checkOnline(),
  }));

  const samplePlayers = createPlayerSampler(() => ({
    host: mcHost,
    port: mcPort || (serverDir ? 0 : DEFAULT_MC_PORT),
    serverDir,
    online: checkOnline(),
    tracker: playerTracker,
  }));

  // GET /api/mc/info — auto-detects the server computer's LAN IP & port
  app.get('/api/mc/info', async (_req, res) => {
    try {
      const info = await resolveServerAddressInfo({
        envAddress: serverAddress,
        envHost: process.env.MC_SERVER_HOST || '',
        envPort: mcPort || process.env.MC_SERVER_PORT || 0,
        serverDir,
      });
      res.json({ ok: true, ...info });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // GET /api/mc/metrics
  app.get('/api/mc/metrics', async (_req, res) => {
    try {
      const [ram, memory] = await Promise.all([
        readRamFromRunBat(runBatPath, DEFAULT_RAM),
        sampleMemory(),
      ]);
      res.json({
        ok: true,
        online: checkOnline(),
        ram,
        memory,
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // GET /api/mc/players
  app.get('/api/mc/players', async (_req, res) => {
    try {
      const snapshot = await samplePlayers();
      res.json({
        ok: true,
        ...snapshot,
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // GET /api/mc/ram
  app.get('/api/mc/ram', async (_req, res) => {
    try {
      const ram = await readRamFromRunBat(runBatPath, DEFAULT_RAM);
      res.json({ ok: true, ram, options: ALLOWED_RAM_OPTIONS });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // POST /api/mc/ram { ram: "8G" }
  app.post('/api/mc/ram', async (req, res) => {
    if (checkOnline()) {
      return res.status(400).json({
        ok: false,
        error: 'Cannot change RAM allocation while the server is online. Stop the server first.',
      });
    }
    try {
      const ram = await updateRamInRunBat(runBatPath, req.body?.ram);
      res.json({ ok: true, ram, message: `RAM updated to ${ram}` });
    } catch (err) {
      res.status(err.statusCode || 500).json({ ok: false, error: err.message });
    }
  });

  // GET /api/mc/whitelist
  app.get('/api/mc/whitelist', async (_req, res) => {
    try {
      const whitelist = await readWhitelist(whitelistPath);
      res.json({ ok: true, whitelist });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // POST /api/mc/whitelist { username: "..." }
  app.post('/api/mc/whitelist', async (req, res) => {
    try {
      const { player, whitelist } = await addWhitelistPlayer(
        whitelistPath,
        req.body?.username,
        fetchImpl
      );
      const reloaded = reloadWhitelistIfOnline();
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

  // DELETE /api/mc/whitelist/:name
  app.delete('/api/mc/whitelist/:name', async (req, res) => {
    try {
      const { removed, whitelist } = await removeWhitelistPlayer(whitelistPath, req.params.name);
      const reloaded = reloadWhitelistIfOnline();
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

  return { playerTracker, samplePlayers, sampleMemory };
}

function startMetricsBroadcast({
  broadcast,
  serverDir,
  isOnline,
  getProcessPid,
  getProcess,
  intervalMs = 3000,
}) {
  if (typeof broadcast !== 'function') {
    throw new Error('startMetricsBroadcast requires a broadcast(payload) function');
  }

  const runBatPath = serverDir ? path.join(serverDir, 'run.bat') : '';
  const checkOnline = () => Boolean(typeof isOnline === 'function' ? isOnline() : false);
  const resolvePid = () => {
    if (typeof getProcessPid === 'function') return getProcessPid() || null;
    if (typeof getProcess === 'function') return getProcess()?.pid || null;
    return null;
  };

  const sampleMemory = createMemorySampler(
    () => ({
      pid: resolvePid(),
      serverDir,
      runBatPath,
      online: checkOnline(),
    }),
    { cacheTtlMs: Math.max(500, Math.floor(intervalMs / 2)) }
  );

  let lastWasOnline = false;
  const timer = setInterval(async () => {
    const online = checkOnline();
    if (!online && !lastWasOnline) return;
    lastWasOnline = online;
    try {
      const memory = await sampleMemory({ force: true });
      broadcast({ type: 'metrics', memory });
    } catch (_err) {
      // Ignore transient probe errors
    }
  }, intervalMs);

  if (typeof timer.unref === 'function') {
    timer.unref();
  }

  return () => clearInterval(timer);
}

module.exports = { attachMcManagementRoutes, startMetricsBroadcast };
