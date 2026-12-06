'use strict';

const assert = require('assert');
const { WebSocket } = require('ws');
const { createMockBridge } = require('../scripts/mock-bridge');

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

async function run() {
  const MOCK_PORT = 3305;
  const UI_PORT = 3306;

  // 1. Start mock bridge on MOCK_PORT
  const mock = createMockBridge(MOCK_PORT);
  await new Promise((resolve) => mock.server.listen(MOCK_PORT, resolve));

  // 2. Start dashboard proxy server pointing at mock bridge
  process.env.PORT = String(UI_PORT);
  process.env.BRIDGE_URL = `http://localhost:${MOCK_PORT}`;
  const { server: uiServer } = require('../server');
  await new Promise((resolve) => uiServer.listen(UI_PORT, resolve));

  try {
    // 3. Verify static dashboard HTML, CSS, JS, and health endpoint
    const htmlRes = await fetch(`http://localhost:${UI_PORT}/`);
    assert.strictEqual(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('Minecraft Server'), 'HTML should contain Minecraft Server title');
    assert.ok(html.includes('Start Server'), 'HTML should contain Start Server button');
    assert.ok(html.includes('Graceful Stop'), 'HTML should contain Graceful Stop button');
    assert.ok(html.includes('Clear Console'), 'HTML should contain Clear Console button');

    const healthRes = await fetch(`http://localhost:${UI_PORT}/api/health`);
    const health = await healthRes.json();
    assert.strictEqual(health.ok, true);

    // 4. Verify WebSocket proxy receives initial status + history payloads
    const ws = new WebSocket(`ws://localhost:${UI_PORT}/ws/mc`);
    const received = [];
    ws.on('message', (data) => received.push(JSON.parse(data.toString())));

    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });

    // Wait briefly for initial status + history messages
    await new Promise((resolve) => setTimeout(resolve, 150));
    const initialStatus = received.find((m) => m.type === 'status');
    const initialHistory = received.find((m) => m.type === 'history');
    assert.ok(initialStatus, 'Expected initial status message over WS proxy');
    assert.strictEqual(initialStatus.online, false);
    assert.ok(initialHistory && Array.isArray(initialHistory.lines) && initialHistory.lines.length >= 1,
      'Expected initial history lines over WS proxy');

    // 5. Verify POST /api/mc/start transitions status -> online and streams log
    const onlinePromise = waitForMessage(ws, (m) => m.type === 'status' && m.online === true);
    const startLogPromise = waitForMessage(ws, (m) => m.type === 'log' && m.line.includes('Done'));
    const startRes = await fetch(`http://localhost:${UI_PORT}/api/mc/start`, { method: 'POST' });
    assert.strictEqual(startRes.status, 200);
    await onlinePromise;
    await startLogPromise;

    // 6. Verify POST /api/mc/command sends { command } and streams output
    const cmdLogPromise = waitForMessage(ws, (m) => m.type === 'log' && m.line.includes('Steve, Alex'));
    const cmdRes = await fetch(`http://localhost:${UI_PORT}/api/mc/command`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ command: 'list' }),
    });
    assert.strictEqual(cmdRes.status, 200);
    await cmdLogPromise;

    // 7. Verify POST /api/mc/stop transitions status -> offline
    const offlinePromise = waitForMessage(ws, (m) => m.type === 'status' && m.online === false);
    const stopRes = await fetch(`http://localhost:${UI_PORT}/api/mc/stop`, { method: 'POST' });
    assert.strictEqual(stopRes.status, 200);
    await offlinePromise;

    ws.close();

    // 8. Verify hub-proxy-snippet works even when express.json() is mounted beforehand
    const http = require('http');
    const express = require('express');
    const { attachMcBridgeProxy } = require('../hub-integration/hub-proxy-snippet');
    const HUB_PORT = 3307;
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

      const hubOnline = waitForMessage(hubWs, (m) => m.type === 'status' && m.online === true);
      const hubStartRes = await fetch(`http://localhost:${HUB_PORT}/api/mc/start`, { method: 'POST' });
      assert.strictEqual(hubStartRes.status, 200);
      await hubOnline;

      const hubCmdLog = waitForMessage(hubWs, (m) => m.type === 'log' && m.line.includes('Hello hub'));
      const hubCmdRes = await fetch(`http://localhost:${HUB_PORT}/api/mc/command`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ command: 'say Hello hub' }),
      });
      assert.strictEqual(hubCmdRes.status, 200);
      await hubCmdLog;

      const hubOffline = waitForMessage(hubWs, (m) => m.type === 'status' && m.online === false);
      const hubStopRes = await fetch(`http://localhost:${HUB_PORT}/api/mc/stop`, { method: 'POST' });
      assert.strictEqual(hubStopRes.status, 200);
      await hubOffline;

      hubWs.close();
    } finally {
      await new Promise((resolve) => hubServer.close(resolve));
    }

    // 9. Verify endpoint auto-detection logic in mc-card.js for local vs remote rgfamily.app
    global.window = { location: { protocol: 'http:', hostname: 'localhost', host: 'localhost:3000' } };
    require('../public/js/mc-card.js');
    const localCfg = global.window.resolveMcBridgeConfig(null);
    assert.strictEqual(localCfg.apiBase, 'http://localhost:3005');
    assert.strictEqual(localCfg.wsUrl, 'ws://localhost:3005');

    global.window.location = { protocol: 'https:', hostname: 'rgfamily.app', host: 'rgfamily.app' };
    const remoteCfg = global.window.resolveMcBridgeConfig(null);
    assert.strictEqual(remoteCfg.apiBase, '');
    assert.strictEqual(remoteCfg.wsUrl, 'wss://rgfamily.app/ws/mc');

    console.log('ALL VERIFICATION CHECKS PASSED!');
  } finally {
    await new Promise((resolve) => uiServer.close(resolve));
    await new Promise((resolve) => mock.server.close(resolve));
  }
}

run().catch((err) => {
  console.error('Verification failed:', err);
  process.exit(1);
});
