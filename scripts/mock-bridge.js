'use strict';

/**
 * Local Mock Minecraft Server Bridge (port 3005)
 * Simulates mc-bridge.js HTTP endpoints (/api/mc/start, /api/mc/stop,
 * /api/mc/command) and WebSocket payloads (status, history, log) so the
 * dashboard card can be developed and tested without a Java Minecraft server.
 */

const http = require('http');
const express = require('express');
const cors = require('cors');
const { WebSocketServer, WebSocket } = require('ws');

const PORT = Number(process.env.MOCK_BRIDGE_PORT) || 3005;

function createMockBridge(port = PORT) {
  const app = express();
  app.use(cors());
  app.use(express.json());

  let online = false;
  const history = [
    '[08:00:01] [MC-Bridge/INFO]: Minecraft Server Bridge initialized on port ' + port,
    '[08:00:01] [MC-Bridge/INFO]: Ready for Start Server command.',
  ];

  const server = http.createServer(app);
  const wss = new WebSocketServer({ server });

  function broadcast(payload) {
    const serialized = JSON.stringify(payload);
    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(serialized);
      }
    }
  }

  function pushLog(line, stream = 'stdout') {
    history.push(line);
    if (history.length > 500) history.shift();
    broadcast({ type: 'log', line, stream });
  }

  function timestamp() {
    const now = new Date();
    return now.toTimeString().slice(0, 8);
  }

  wss.on('connection', (ws) => {
    ws.send(JSON.stringify({ type: 'status', status: online ? 'online' : 'offline', online }));
    ws.send(JSON.stringify({ type: 'history', lines: history }));
  });

  app.post('/api/mc/start', (_req, res) => {
    if (online) {
      return res.status(409).json({ ok: false, error: 'Server is already online.' });
    }
    online = true;
    broadcast({ type: 'status', status: 'online', online: true });
    pushLog(`[${timestamp()}] [Server thread/INFO]: Starting minecraft server version 1.21.4`);
    pushLog(`[${timestamp()}] [Server thread/INFO]: Loading properties and preparing level "world"`);
    pushLog(`[${timestamp()}] [Server thread/INFO]: Done (1.42s)! For help, type "help"`);
    return res.json({ ok: true, status: 'online', message: 'Minecraft server started.' });
  });

  app.post('/api/mc/stop', (_req, res) => {
    if (!online) {
      return res.status(409).json({ ok: false, error: 'Server is already offline.' });
    }
    pushLog(`[${timestamp()}] [Server thread/INFO]: Stopping the server`);
    pushLog(`[${timestamp()}] [Server thread/INFO]: Saving worlds and chunks for level 'world'`);
    online = false;
    broadcast({ type: 'status', status: 'offline', online: false });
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
    pushLog(`> ${command}`);
    if (command.toLowerCase() === 'list') {
      pushLog(`[${timestamp()}] [Server thread/INFO]: There are 2 of a max of 20 players online: Steve, Alex`);
    } else if (command.toLowerCase().startsWith('say ')) {
      pushLog(`[${timestamp()}] [Server thread/INFO]: [Server] ${command.slice(4)}`);
    } else if (command.toLowerCase() === 'warn-test') {
      pushLog(`[${timestamp()}] [Server thread/WARN]: Can't keep up! Is the server overloaded?`);
    } else if (command.toLowerCase() === 'err-test') {
      pushLog(`[${timestamp()}] [Server thread/ERROR]: Simulated stderr error line`, 'stderr');
    } else {
      pushLog(`[${timestamp()}] [Server thread/INFO]: Executed command "${command}"`);
    }
    return res.json({ ok: true, command });
  });

  return { app, server, wss };
}

if (require.main === module) {
  const { server } = createMockBridge(PORT);
  server.listen(PORT, () => {
    console.log(`[Mock MC-Bridge] Listening on http://localhost:${PORT} (WS: ws://localhost:${PORT})`);
  });
}

module.exports = { createMockBridge };
