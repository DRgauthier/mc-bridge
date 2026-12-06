'use strict';

/**
 * Drop-in RAM & Whitelist routes for your local mc-bridge.js (port 3005).
 *
 * Usage inside Documents/rgfamily_web/Minecraft Server Bridge/mc-bridge.js:
 *
 *   const { attachMcManagementRoutes } = require('./mc-bridge-routes-snippet');
 *
 *   attachMcManagementRoutes(app, {
 *     serverDir: MC_SERVER_DIR,           // Folder containing run.bat & whitelist.json
 *     isOnline: () => Boolean(mcProcess), // Returns true when Minecraft is running
 *     sendStdin: (cmd) => {
 *       if (mcProcess && mcProcess.stdin && !mcProcess.stdin.destroyed) {
 *         mcProcess.stdin.write(`${cmd}\n`);
 *         return true;
 *       }
 *       return false;
 *     },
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

function attachMcManagementRoutes(app, { serverDir, isOnline, sendStdin, fetchImpl = global.fetch }) {
  if (!serverDir) {
    throw new Error('attachMcManagementRoutes requires options.serverDir');
  }

  const runBatPath = path.join(serverDir, 'run.bat');
  const whitelistPath = path.join(serverDir, 'whitelist.json');

  const checkOnline = () => Boolean(typeof isOnline === 'function' ? isOnline() : false);
  const reloadWhitelistIfOnline = () => {
    if (!checkOnline() || typeof sendStdin !== 'function') return false;
    return Boolean(sendStdin('whitelist reload'));
  };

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
}

module.exports = { attachMcManagementRoutes };
