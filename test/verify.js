'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const express = require('express');
const { WebSocket } = require('ws');
const { createMockBridge } = require('../scripts/mock-bridge');
const { attachMcBridgeProxy } = require('../hub-integration/hub-proxy-snippet');
const { formatMojangUuid } = require('../lib/mc-server-files');

async function waitForMessage(ws, predicate, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMsg);
      reject(new Error('Timed out waiting for WebSocket message'));
    }, timeoutMs);

    function onMsg(raw) {
      try {
        const parsed = JSON.parse(raw.toString());
        if (predicate(parsed)) {
          clearTimeout(timer);
          ws.off('message', onMsg);
          resolve(parsed);
        }
      } catch (_err) {
        // ignore non-json
      }
    }

    ws.on('message', onMsg);
  });
}

// Deterministic Mojang API stub for offline automated tests
function createMojangFetchStub() {
  const profiles = {
    notch: { id: '069a79f444e94726a5befca90e38aaf5', name: 'Notch' },
    jeb_: { id: '853c80ef3c3749fdaa49938b674adae6', name: 'jeb_' },
  };
  const calls = [];

  const stub = async (url) => {
    calls.push(url);
    const prefix = 'https://api.mojang.com/users/profiles/minecraft/';
    assert.ok(url.startsWith(prefix), `Unexpected Mojang URL: ${url}`);
    const requested = decodeURIComponent(url.slice(prefix.length)).toLowerCase();
    const match = profiles[requested];
    if (!match) {
      return { ok: false, status: 404, json: async () => ({ errorMessage: 'Not found' }) };
    }
    return { ok: true, status: 200, json: async () => match };
  };

  stub.calls = calls;
  return stub;
}

async function run() {
  const MOCK_PORT = 3305;
  const UI_PORT = 3306;
  const HUB_PORT = 3307;

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-bridge-verify-'));
  const mojangStub = createMojangFetchStub();

  // 1. Start mock bridge on MOCK_PORT with isolated serverDir and Mojang stub
  const mock = createMockBridge(MOCK_PORT, { serverDir: tempDir, fetchImpl: mojangStub });
  await new Promise((resolve) => mock.server.listen(MOCK_PORT, resolve));

  // 2. Start standalone dashboard proxy server pointing at mock bridge
  process.env.PORT = String(UI_PORT);
  process.env.BRIDGE_URL = `http://localhost:${MOCK_PORT}`;
  delete process.env.MC_SERVER_DIR;
  const { server: uiServer } = require('../server');
  await new Promise((resolve) => uiServer.listen(UI_PORT, resolve));

  try {
    // 3. Verify static dashboard HTML & drop-in snippet include all required UI features
    const htmlRes = await fetch(`http://localhost:${UI_PORT}/`);
    assert.strictEqual(htmlRes.status, 200);
    const html = await htmlRes.text();
    const snippetHtml = fs.readFileSync(
      path.join(__dirname, '..', 'hub-integration', 'mc-card-snippet.html'),
      'utf8'
    );

    for (const [label, doc] of [['public/index.html', html], ['mc-card-snippet.html', snippetHtml]]) {
      assert.ok(doc.includes('Vanilla Minecraft Server &bull; Java 26.2'), `${label}: missing version label`);
      assert.ok(doc.includes('Start Server'), `${label}: missing Start Server button`);
      assert.ok(doc.includes('Graceful Stop'), `${label}: missing Graceful Stop button`);
      assert.ok(doc.includes('Clear Console'), `${label}: missing Clear Console button`);
      assert.ok(doc.includes('6 GB (Default)'), `${label}: missing 6 GB (Default) RAM option`);
      assert.ok(doc.includes('12 GB'), `${label}: missing 12 GB RAM option`);
      assert.ok(doc.includes('Server Address'), `${label}: missing Server Address bar`);
      assert.ok(doc.includes('data-mc-address-toggle'), `${label}: missing Eye toggle`);
      assert.ok(doc.includes('data-mc-address-copy'), `${label}: missing Copy button`);
      assert.ok(doc.includes('Whitelist Manager'), `${label}: missing Whitelist Manager`);
      assert.ok(doc.includes('Add Player'), `${label}: missing Add Player button`);
    }

    const healthRes = await fetch(`http://localhost:${UI_PORT}/api/health`);
    const health = await healthRes.json();
    assert.strictEqual(health.ok, true);

    // 4. Verify UUID formatting helper (8-4-4-4-12)
    assert.strictEqual(
      formatMojangUuid('069a79f444e94726a5befca90e38aaf5'),
      '069a79f4-44e9-4726-a5be-fca90e38aaf5'
    );

    // 5. Verify WebSocket proxy receives initial status + history payloads
    const ws = new WebSocket(`ws://localhost:${UI_PORT}/ws/mc`);
    const received = [];
    ws.on('message', (data) => received.push(JSON.parse(data.toString())));

    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });

    await new Promise((resolve) => setTimeout(resolve, 150));
    const initialStatus = received.find((m) => m.type === 'status');
    const initialHistory = received.find((m) => m.type === 'history');
    assert.ok(initialStatus, 'Expected initial status message over WS proxy');
    assert.strictEqual(initialStatus.online, false);
    assert.ok(initialHistory && Array.isArray(initialHistory.lines) && initialHistory.lines.length >= 1);

    // 6. Verify Dynamic RAM GET + POST while OFFLINE updates run.bat (-Xmx and -Xms)
    const initialRamRes = await fetch(`http://localhost:${UI_PORT}/api/mc/ram`);
    assert.strictEqual(initialRamRes.status, 200);
    const initialRam = await initialRamRes.json();
    assert.strictEqual(initialRam.ram, '6G');

    const updateRamRes = await fetch(`http://localhost:${UI_PORT}/api/mc/ram`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ram: '8G' }),
    });
    assert.strictEqual(updateRamRes.status, 200);
    const updatedRamBody = await updateRamRes.json();
    assert.strictEqual(updatedRamBody.ram, '8G');

    const runBatContent = fs.readFileSync(mock.runBatPath, 'utf8');
    assert.ok(runBatContent.includes('-Xms8G'), 'run.bat should contain -Xms8G');
    assert.ok(runBatContent.includes('-Xmx8G'), 'run.bat should contain -Xmx8G');

    const verifyRamRes = await fetch(`http://localhost:${UI_PORT}/api/mc/ram`);
    assert.strictEqual((await verifyRamRes.json()).ram, '8G');

    // 7. Verify POST /api/mc/start transitions status -> online and rejects RAM update with 400
    const onlinePromise = waitForMessage(ws, (m) => m.type === 'status' && m.online === true);
    const startLogPromise = waitForMessage(ws, (m) => m.type === 'log' && m.line.includes('Done'));
    const startRes = await fetch(`http://localhost:${UI_PORT}/api/mc/start`, { method: 'POST' });
    assert.strictEqual(startRes.status, 200);
    await onlinePromise;
    await startLogPromise;

    const onlineRamReject = await fetch(`http://localhost:${UI_PORT}/api/mc/ram`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ram: '12G' }),
    });
    assert.strictEqual(onlineRamReject.status, 400, 'POST /api/mc/ram must reject with 400 while online');
    assert.ok(fs.readFileSync(mock.runBatPath, 'utf8').includes('-Xmx8G'), 'run.bat must stay at 8G');

    // 8. Verify Whitelist GET, POST (Mojang UUID + hyphenation + live whitelist reload), and DELETE
    const emptyWlRes = await fetch(`http://localhost:${UI_PORT}/api/mc/whitelist`);
    assert.strictEqual(emptyWlRes.status, 200);
    assert.deepStrictEqual((await emptyWlRes.json()).whitelist, []);

    const reloadAfterAdd = waitForMessage(
      ws,
      (m) => m.type === 'log' && m.line.includes('Reloaded the whitelist')
    );
    const addWlRes = await fetch(`http://localhost:${UI_PORT}/api/mc/whitelist`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'notch' }),
    });
    assert.strictEqual(addWlRes.status, 201);
    const addedBody = await addWlRes.json();
    assert.deepStrictEqual(addedBody.player, {
      uuid: '069a79f4-44e9-4726-a5be-fca90e38aaf5',
      name: 'Notch',
    });
    assert.strictEqual(addedBody.reloaded, true);
    await reloadAfterAdd;

    // Confirm whitelist.json persisted on disk with formatted UUID
    const diskWhitelist = JSON.parse(fs.readFileSync(mock.whitelistPath, 'utf8'));
    assert.deepStrictEqual(diskWhitelist, [
      { uuid: '069a79f4-44e9-4726-a5be-fca90e38aaf5', name: 'Notch' },
    ]);

    // Unknown player -> 404, duplicate player -> 409
    const unknownRes = await fetch(`http://localhost:${UI_PORT}/api/mc/whitelist`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'NonExistent99' }),
    });
    assert.strictEqual(unknownRes.status, 404);

    const dupRes = await fetch(`http://localhost:${UI_PORT}/api/mc/whitelist`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'Notch' }),
    });
    assert.strictEqual(dupRes.status, 409);

    // DELETE /api/mc/whitelist/:name removes entry and triggers whitelist reload while online
    const reloadAfterDelete = waitForMessage(
      ws,
      (m) => m.type === 'log' && m.line.includes('Reloaded the whitelist')
    );
    const delWlRes = await fetch(`http://localhost:${UI_PORT}/api/mc/whitelist/Notch`, {
      method: 'DELETE',
    });
    assert.strictEqual(delWlRes.status, 200);
    const delBody = await delWlRes.json();
    assert.deepStrictEqual(delBody.whitelist, []);
    assert.strictEqual(delBody.reloaded, true);
    await reloadAfterDelete;

    // 9. Verify POST /api/mc/command and POST /api/mc/stop
    const cmdLogPromise = waitForMessage(ws, (m) => m.type === 'log' && m.line.includes('Steve, Alex'));
    const cmdRes = await fetch(`http://localhost:${UI_PORT}/api/mc/command`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ command: 'list' }),
    });
    assert.strictEqual(cmdRes.status, 200);
    await cmdLogPromise;

    const offlinePromise = waitForMessage(ws, (m) => m.type === 'status' && m.online === false);
    const stopRes = await fetch(`http://localhost:${UI_PORT}/api/mc/stop`, { method: 'POST' });
    assert.strictEqual(stopRes.status, 200);
    await offlinePromise;

    ws.close();

    // 10. Verify hub-proxy-snippet works with express.json() mounted beforehand (GET/POST/DELETE + WS)
    const hubApp = express();
    hubApp.use(express.json());
    const hubServer = http.createServer(hubApp);
    attachMcBridgeProxy(hubApp, hubServer, `http://localhost:${MOCK_PORT}`);
    await new Promise((resolve) => hubServer.listen(HUB_PORT, resolve));

    try {
      const hubWs = new WebSocket(`ws://localhost:${HUB_PORT}/ws/mc`);
      await new Promise((resolve, reject) => {
        hubWs.once('open', resolve);
        hubWs.once('error', reject);
      });

      const hubRamRes = await fetch(`http://localhost:${HUB_PORT}/api/mc/ram`);
      assert.strictEqual(hubRamRes.status, 200);
      assert.strictEqual((await hubRamRes.json()).ram, '8G');

      const hubAddRes = await fetch(`http://localhost:${HUB_PORT}/api/mc/whitelist`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'jeb_' }),
      });
      assert.strictEqual(hubAddRes.status, 201);
      assert.strictEqual((await hubAddRes.json()).player.uuid, '853c80ef-3c37-49fd-aa49-938b674adae6');

      const hubDelRes = await fetch(`http://localhost:${HUB_PORT}/api/mc/whitelist/jeb_`, {
        method: 'DELETE',
      });
      assert.strictEqual(hubDelRes.status, 200);
      assert.deepStrictEqual((await hubDelRes.json()).whitelist, []);

      const hubOnline = waitForMessage(hubWs, (m) => m.type === 'status' && m.online === true);
      const hubStartRes = await fetch(`http://localhost:${HUB_PORT}/api/mc/start`, { method: 'POST' });
      assert.strictEqual(hubStartRes.status, 200);
      await hubOnline;

      const hubOffline = waitForMessage(hubWs, (m) => m.type === 'status' && m.online === false);
      const hubStopRes = await fetch(`http://localhost:${HUB_PORT}/api/mc/stop`, { method: 'POST' });
      assert.strictEqual(hubStopRes.status, 200);
      await hubOffline;

      hubWs.terminate();
    } finally {
      hubServer.closeAllConnections?.();
      await new Promise((resolve) => hubServer.close(resolve));
    }

    // 11. Verify endpoint & serverAddress auto-detection logic in mc-card.js
    global.window = { location: { protocol: 'http:', hostname: 'localhost', host: 'localhost:3000' } };
    require('../public/js/mc-card.js');
    const localCfg = global.window.resolveMcBridgeConfig({ dataset: { serverAddress: 'play.rgfamily.app' } });
    assert.strictEqual(localCfg.apiBase, 'http://localhost:3005');
    assert.strictEqual(localCfg.wsUrl, 'ws://localhost:3005');
    assert.strictEqual(localCfg.serverAddress, 'play.rgfamily.app');

    global.window.location = { protocol: 'https:', hostname: 'rgfamily.app', host: 'rgfamily.app' };
    global.window.MC_BRIDGE_CONFIG = { serverAddress: 'mc.custom.example' };
    const remoteCfg = global.window.resolveMcBridgeConfig(null);
    assert.strictEqual(remoteCfg.apiBase, '');
    assert.strictEqual(remoteCfg.wsUrl, 'wss://rgfamily.app/ws/mc');
    assert.strictEqual(remoteCfg.serverAddress, 'mc.custom.example');

    console.log('ALL VERIFICATION CHECKS PASSED!');
  } finally {
    uiServer.closeAllConnections?.();
    mock.server.closeAllConnections?.();
    await new Promise((resolve) => uiServer.close(resolve));
    await new Promise((resolve) => mock.server.close(resolve));
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

run()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('Verification failed:', err);
    process.exit(1);
  });
