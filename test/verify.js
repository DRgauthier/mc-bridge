'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const express = require('express');
const { WebSocket } = require('ws');
const { spawn, execFileSync } = require('child_process');
const { createMockBridge } = require('../scripts/mock-bridge');
const { attachMcBridgeProxy } = require('../hub-integration/hub-proxy-snippet');
const { formatMojangUuid } = require('../lib/mc-server-files');
const {
  parseSizeToBytes,
  extractXmxFromCommandLine,
  parseJcmdHeapInfo,
  sampleMinecraftMemory,
} = require('../lib/mc-metrics');
const {
  encodeVarInt,
  parsePlayerLogLine,
  createPlayerTracker,
  queryMinecraftServerStatus,
} = require('../lib/mc-players');
const {
  detectLanIpv4,
  resolveServerAddressInfo,
} = require('../lib/mc-network');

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
      assert.ok(!doc.includes('mc.rgfamily.app'), `${label}: should not broadcast mc.rgfamily.app`);
      assert.ok(
        !/<section[^>]*data-server-address=/.test(doc),
        `${label}: should not hardcode a personal IP on <section class="mc-card">`
      );
      assert.ok(doc.includes('Start Server'), `${label}: missing Start Server button`);
      assert.ok(doc.includes('Graceful Stop'), `${label}: missing Graceful Stop button`);
      assert.ok(doc.includes('Clear Console'), `${label}: missing Clear Console button`);
      assert.ok(doc.includes('6 GB (Default)'), `${label}: missing 6 GB (Default) RAM option`);
      assert.ok(doc.includes('12 GB'), `${label}: missing 12 GB RAM option`);
      assert.ok(doc.includes('RAM Utilization'), `${label}: missing RAM Utilization meter`);
      assert.ok(doc.includes('data-mc-ram-meter'), `${label}: missing data-mc-ram-meter`);
      assert.ok(doc.includes('data-mc-ram-values'), `${label}: missing data-mc-ram-values`);
      assert.ok(doc.includes('data-mc-ram-fill'), `${label}: missing data-mc-ram-fill`);
      assert.ok(doc.includes('Active Players'), `${label}: missing Active Players section`);
      assert.ok(doc.includes('data-mc-players'), `${label}: missing data-mc-players`);
      assert.ok(doc.includes('data-mc-players-count'), `${label}: missing data-mc-players-count`);
      assert.ok(doc.includes('data-mc-players-list'), `${label}: missing data-mc-players-list`);
      assert.ok(doc.includes('data-mc-players-refresh'), `${label}: missing data-mc-players-refresh`);
      assert.ok(doc.includes('Server Address'), `${label}: missing Server Address bar`);
      assert.ok(doc.includes('data-mc-address-toggle'), `${label}: missing Eye toggle`);
      assert.ok(doc.includes('data-mc-address-copy'), `${label}: missing Copy button`);
      assert.ok(doc.includes('Whitelist Manager'), `${label}: missing Whitelist Manager`);
      assert.ok(doc.includes('Add Player'), `${label}: missing Add Player button`);
    }

    const healthRes = await fetch(`http://localhost:${UI_PORT}/api/health`);
    const health = await healthRes.json();
    assert.strictEqual(health.ok, true);

    // 4. Verify UUID formatting helper (8-4-4-4-12) and mc-metrics parsers
    assert.strictEqual(
      formatMojangUuid('069a79f444e94726a5befca90e38aaf5'),
      '069a79f4-44e9-4726-a5be-fca90e38aaf5'
    );

    assert.strictEqual(parseSizeToBytes('6G'), 6 * 1024 ** 3);
    assert.strictEqual(parseSizeToBytes('6144M'), 6 * 1024 ** 3);
    assert.strictEqual(parseSizeToBytes('23192K'), 23192 * 1024);
    assert.strictEqual(
      extractXmxFromCommandLine('java -Xms4G -Xmx8G -jar server.jar nogui'),
      8 * 1024 ** 3
    );

    const g1Parsed = parseJcmdHeapInfo(
      '2601:\n garbage-first heap   total 67584K, used 23192K [0x00000000f8000000, 0x0000000100000000)\n'
    );
    assert.strictEqual(g1Parsed.gcType, 'G1GC');
    assert.strictEqual(g1Parsed.usedBytes, 23192 * 1024);
    assert.strictEqual(g1Parsed.committedBytes, 67584 * 1024);
    assert.strictEqual(g1Parsed.maxBytes, 128 * 1024 * 1024);

    const zgcParsed = parseJcmdHeapInfo(
      '2918:\n ZHeap           used 28M, capacity 64M, max capacity 128M\n'
    );
    assert.strictEqual(zgcParsed.gcType, 'ZGC');
    assert.strictEqual(zgcParsed.usedBytes, 28 * 1024 * 1024);
    assert.strictEqual(zgcParsed.committedBytes, 64 * 1024 * 1024);
    assert.strictEqual(zgcParsed.maxBytes, 128 * 1024 * 1024);

    const parallelParsed = parseJcmdHeapInfo(
      '2679:\n PSYoungGen      total 18944K, used 1638K\n ParOldGen       total 44032K, used 21554K\n'
    );
    assert.strictEqual(parallelParsed.gcType, 'ParallelGC');
    assert.strictEqual(parallelParsed.usedBytes, (1638 + 21554) * 1024);

    // 4b. Verify Windows parent->child (cmd.exe -> java.exe) resolution & RSS fallback via mocked execImpl
    const winSample = await sampleMinecraftMemory({
      pid: 1000,
      online: true,
      platform: 'win32',
      fallbackMaxRam: '6G',
      execImpl: async (cmd, args) => {
        if (cmd === 'powershell.exe') {
          return {
            stdout: JSON.stringify([
              {
                ProcessId: 1000,
                ParentProcessId: 500,
                Name: 'cmd.exe',
                ExecutablePath: 'C:\\Windows\\System32\\cmd.exe',
                CommandLine: 'cmd.exe /c run.bat',
                WorkingSetSize: 5 * 1024 * 1024,
                PrivatePageCount: 2 * 1024 * 1024,
              },
              {
                ProcessId: 2000,
                ParentProcessId: 1000,
                Name: 'java.exe',
                ExecutablePath: 'C:\\Java\\jdk-26\\bin\\java.exe',
                CommandLine: 'java -Xms6G -Xmx6G -jar server.jar nogui',
                WorkingSetSize: 3 * 1024 ** 3,
                PrivatePageCount: 4 * 1024 ** 3,
              },
            ]),
            stderr: '',
          };
        }
        if (cmd.endsWith('jcmd.exe') && args[0] === '2000') {
          return {
            stdout: '2000:\n garbage-first heap   total 4194304K, used 2621440K [0x0000000680000000, 0x0000000800000000)\n',
            stderr: '',
          };
        }
        throw new Error(`Unexpected command: ${cmd}`);
      },
    });
    assert.strictEqual(winSample.available, true);
    assert.strictEqual(winSample.pid, 2000);
    assert.strictEqual(winSample.source, 'jvm-heap');
    assert.strictEqual(winSample.maxBytes, 6 * 1024 ** 3);
    assert.strictEqual(winSample.usedBytes, 2621440 * 1024);
    assert.ok(winSample.percent > 40 && winSample.percent < 45);

    // 4c. Verify real JVM probing via jcmd when Java & jcmd are available on this host
    try {
      execFileSync('javac', ['-version'], { stdio: 'ignore' });
      const javaDir = path.join(tempDir, 'jvm-probe');
      fs.mkdirSync(javaDir, { recursive: true });
      const javaSrc = path.join(javaDir, 'DummyMc.java');
      fs.writeFileSync(
        javaSrc,
        'public class DummyMc { public static void main(String[] a) throws Exception { byte[] buf = new byte[16 * 1024 * 1024]; Thread.sleep(15000); System.out.println(buf.length); } }'
      );
      execFileSync('javac', [javaSrc]);
      const javaProc = spawn('java', ['-Xms64M', '-Xmx128M', '-cp', javaDir, 'DummyMc'], {
        stdio: 'ignore',
      });
      try {
        await new Promise((resolve) => setTimeout(resolve, 600));
        const liveSample = await sampleMinecraftMemory({
          pid: javaProc.pid,
          online: true,
        });
        assert.strictEqual(liveSample.available, true);
        assert.strictEqual(liveSample.pid, javaProc.pid);
        assert.strictEqual(liveSample.source, 'jvm-heap');
        assert.strictEqual(liveSample.maxBytes, 128 * 1024 * 1024);
        assert.ok(liveSample.usedBytes >= 16 * 1024 * 1024, 'Expected at least 16 MB used heap');
        assert.ok(liveSample.percent > 10 && liveSample.percent <= 100);
      } finally {
        javaProc.kill('SIGKILL');
      }
    } catch (_noJdk) {
      // Skip live JDK test if javac/jcmd is not installed
    }

    // 4d. Verify active player console parser, tracker, and Server List Ping (SLP) TCP client
    assert.deepStrictEqual(
      parsePlayerLogLine('[14:23:10] [Server thread/INFO]: Steve joined the game'),
      { event: 'join', name: 'Steve' }
    );
    assert.deepStrictEqual(
      parsePlayerLogLine('[14:25:00] [Server thread/INFO]: Steve left the game'),
      { event: 'leave', name: 'Steve' }
    );
    assert.strictEqual(
      parsePlayerLogLine('[14:25:01] [Server thread/INFO]: <Troll> Steve joined the game'),
      null,
      'Chat messages must not spoof player joins'
    );
    assert.deepStrictEqual(
      parsePlayerLogLine(
        '[14:26:00] [Server thread/INFO]: There are 2 of a max of 20 players online: Steve, Alex'
      ),
      {
        event: 'list',
        onlineCount: 2,
        maxPlayers: 20,
        players: [
          { name: 'Steve', uuid: null },
          { name: 'Alex', uuid: null },
        ],
      }
    );

    const tracker = createPlayerTracker();
    tracker.processLine('[14:23:10] [Server thread/INFO]: Steve joined the game');
    tracker.processLine('[14:23:15] [Server thread/INFO]: Alex joined the game');
    assert.deepStrictEqual(
      tracker.getSnapshot({ online: true }).players.map((p) => p.name),
      ['Alex', 'Steve']
    );
    tracker.processLine('[14:24:00] [Server thread/INFO]: Steve left the game');
    assert.deepStrictEqual(
      tracker.getSnapshot({ online: true }).players.map((p) => p.name),
      ['Alex']
    );

    // Mock TCP Minecraft Server List Ping (SLP) server round-trip
    const slpPayload = JSON.stringify({
      version: { name: '26.2', protocol: 769 },
      players: {
        max: 20,
        online: 2,
        sample: [
          { name: 'Steve', id: '8667ba71-b85a-4004-af54-457a9734eed7' },
          { name: 'Anonymous Player', id: '00000000-0000-0000-0000-000000000000' },
        ],
      },
    });
    const slpServer = net.createServer((socket) => {
      socket.once('data', () => {
        const jsonBuf = Buffer.from(slpPayload, 'utf8');
        const body = Buffer.concat([encodeVarInt(0x00), encodeVarInt(jsonBuf.length), jsonBuf]);
        const packet = Buffer.concat([encodeVarInt(body.length), body]);
        socket.end(packet);
      });
    });
    await new Promise((resolve) => slpServer.listen(0, '127.0.0.1', resolve));
    try {
      const { port: slpPort } = slpServer.address();
      const ping = await queryMinecraftServerStatus({ host: '127.0.0.1', port: slpPort, timeoutMs: 2000 });
      assert.strictEqual(ping.online, true);
      assert.strictEqual(ping.onlineCount, 2);
      assert.strictEqual(ping.maxPlayers, 20);
      assert.deepStrictEqual(ping.sample, [
        { name: 'Steve', uuid: '8667ba71-b85a-4004-af54-457a9734eed7' },
      ]);
    } finally {
      await new Promise((resolve) => slpServer.close(resolve));
    }

    // 4e. Verify server computer LAN IP auto-detection and GET /api/mc/info endpoint
    const mockInterfaces = {
      Loopback: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
      'vEthernet (WSL)': [{ address: '172.24.16.1', family: 'IPv4', internal: false }],
      docker0: [{ address: '172.17.0.1', family: 'IPv4', internal: false }],
      Tailscale: [{ address: '100.88.12.34', family: 'IPv4', internal: false }],
      'Wi-Fi': [
        { address: 'fe80::1', family: 'IPv6', internal: false },
        { address: '192.168.1.50', family: 'IPv4', internal: false },
      ],
    };
    assert.strictEqual(detectLanIpv4(mockInterfaces), '192.168.1.50');

    const autoInfo = await resolveServerAddressInfo({ networkInterfaces: mockInterfaces });
    assert.strictEqual(autoInfo.serverAddress, '192.168.1.50:25565');
    assert.strictEqual(autoInfo.port, 25565);
    assert.strictEqual(autoInfo.source, 'auto-lan');

    const envOverrideInfo = await resolveServerAddressInfo({
      envAddress: '10.0.0.25:25566',
      networkInterfaces: mockInterfaces,
    });
    assert.strictEqual(envOverrideInfo.serverAddress, '10.0.0.25:25566');
    assert.strictEqual(envOverrideInfo.port, 25566);
    assert.strictEqual(envOverrideInfo.source, 'env');

    const uiInfoRes = await fetch(`http://localhost:${UI_PORT}/api/mc/info`);
    assert.strictEqual(uiInfoRes.status, 200);
    const uiInfo = await uiInfoRes.json();
    assert.strictEqual(uiInfo.ok, true);
    assert.strictEqual(uiInfo.port, 25565);
    assert.ok(
      uiInfo.serverAddress === null || typeof uiInfo.serverAddress === 'string',
      'GET /api/mc/info should return serverAddress string or null'
    );

    // 5. Verify WebSocket proxy receives initial status + metrics + players + history payloads
    const ws = new WebSocket(`ws://localhost:${UI_PORT}/ws/mc`);
    const received = [];
    ws.on('message', (data) => received.push(JSON.parse(data.toString())));

    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });

    await new Promise((resolve) => setTimeout(resolve, 150));
    const initialStatus = received.find((m) => m.type === 'status');
    const initialMetrics = received.find((m) => m.type === 'metrics');
    const initialPlayers = received.find((m) => m.type === 'players');
    const initialHistory = received.find((m) => m.type === 'history');
    assert.ok(initialStatus, 'Expected initial status message over WS proxy');
    assert.strictEqual(initialStatus.online, false);
    assert.ok(initialMetrics && initialMetrics.memory, 'Expected initial metrics message over WS proxy');
    assert.strictEqual(initialMetrics.memory.usedBytes, 0);
    assert.strictEqual(initialMetrics.memory.maxBytes, 6 * 1024 ** 3);
    assert.ok(initialPlayers && Array.isArray(initialPlayers.players), 'Expected initial players message over WS proxy');
    assert.strictEqual(initialPlayers.online, false);
    assert.strictEqual(initialPlayers.players.length, 0);
    assert.ok(initialHistory && Array.isArray(initialHistory.lines) && initialHistory.lines.length >= 1);

    // 6. Verify Dynamic RAM GET + POST while OFFLINE updates run.bat (-Xmx and -Xms) and /api/mc/metrics pool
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

    const offlineMetricsRes = await fetch(`http://localhost:${UI_PORT}/api/mc/metrics`);
    assert.strictEqual(offlineMetricsRes.status, 200);
    const offlineMetrics = await offlineMetricsRes.json();
    assert.strictEqual(offlineMetrics.ok, true);
    assert.strictEqual(offlineMetrics.online, false);
    assert.strictEqual(offlineMetrics.ram, '8G');
    assert.strictEqual(offlineMetrics.memory.maxBytes, 8 * 1024 ** 3);
    assert.strictEqual(offlineMetrics.memory.usedBytes, 0);

    // 7. Verify POST /api/mc/start transitions status -> online, broadcasts live RAM metrics, and rejects RAM update with 400
    const onlinePromise = waitForMessage(ws, (m) => m.type === 'status' && m.online === true);
    const onlineMetricsPromise = waitForMessage(
      ws,
      (m) => m.type === 'metrics' && m.memory && m.memory.online === true && m.memory.usedBytes > 0
    );
    const startLogPromise = waitForMessage(ws, (m) => m.type === 'log' && m.line.includes('Done'));
    const startRes = await fetch(`http://localhost:${UI_PORT}/api/mc/start`, { method: 'POST' });
    assert.strictEqual(startRes.status, 200);
    await onlinePromise;
    const wsOnlineMetrics = await onlineMetricsPromise;
    assert.strictEqual(wsOnlineMetrics.memory.maxBytes, 8 * 1024 ** 3);
    assert.ok(wsOnlineMetrics.memory.percent > 0 && wsOnlineMetrics.memory.percent <= 100);
    await startLogPromise;

    const onlineMetricsRes = await fetch(`http://localhost:${UI_PORT}/api/mc/metrics`);
    assert.strictEqual(onlineMetricsRes.status, 200);
    const onlineMetrics = await onlineMetricsRes.json();
    assert.strictEqual(onlineMetrics.ok, true);
    assert.strictEqual(onlineMetrics.online, true);
    assert.strictEqual(onlineMetrics.memory.maxBytes, 8 * 1024 ** 3);
    assert.ok(onlineMetrics.memory.usedBytes > 0 && onlineMetrics.memory.usedBytes <= 8 * 1024 ** 3);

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

    // 9. Verify GET /api/mc/players, live join/leave, POST /api/mc/command, and POST /api/mc/stop
    const onlinePlayersRes = await fetch(`http://localhost:${UI_PORT}/api/mc/players`);
    assert.strictEqual(onlinePlayersRes.status, 200);
    const onlinePlayers = await onlinePlayersRes.json();
    assert.strictEqual(onlinePlayers.ok, true);
    assert.strictEqual(onlinePlayers.online, true);
    assert.strictEqual(onlinePlayers.onlineCount, 2);
    assert.strictEqual(onlinePlayers.maxPlayers, 20);
    assert.deepStrictEqual(
      onlinePlayers.players.map((p) => p.name),
      ['Alex', 'Steve']
    );

    const cmdLogPromise = waitForMessage(ws, (m) => m.type === 'log' && m.line.includes('Steve, Alex'));
    const cmdRes = await fetch(`http://localhost:${UI_PORT}/api/mc/command`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ command: 'list' }),
    });
    assert.strictEqual(cmdRes.status, 200);
    await cmdLogPromise;

    const joinPlayersPromise = waitForMessage(
      ws,
      (m) => m.type === 'players' && m.onlineCount === 3 && m.players.some((p) => p.name === 'Notch')
    );
    const joinCmdRes = await fetch(`http://localhost:${UI_PORT}/api/mc/command`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ command: 'mock-join Notch' }),
    });
    assert.strictEqual(joinCmdRes.status, 200);
    await joinPlayersPromise;

    const leavePlayersPromise = waitForMessage(
      ws,
      (m) => m.type === 'players' && m.onlineCount === 2 && !m.players.some((p) => p.name === 'Steve')
    );
    const leaveCmdRes = await fetch(`http://localhost:${UI_PORT}/api/mc/command`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ command: 'mock-leave Steve' }),
    });
    assert.strictEqual(leaveCmdRes.status, 200);
    await leavePlayersPromise;

    const offlinePromise = waitForMessage(ws, (m) => m.type === 'status' && m.online === false);
    const offlinePlayersPromise = waitForMessage(
      ws,
      (m) => m.type === 'players' && m.online === false && m.players.length === 0
    );
    const stopRes = await fetch(`http://localhost:${UI_PORT}/api/mc/stop`, { method: 'POST' });
    assert.strictEqual(stopRes.status, 200);
    await offlinePromise;
    await offlinePlayersPromise;

    ws.close();

    // 10. Verify hub-proxy-snippet works with express.json() mounted beforehand (GET/POST/DELETE + WS + metrics + players)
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

      const hubMetricsRes = await fetch(`http://localhost:${HUB_PORT}/api/mc/metrics`);
      assert.strictEqual(hubMetricsRes.status, 200);
      const hubMetrics = await hubMetricsRes.json();
      assert.strictEqual(hubMetrics.ok, true);
      assert.strictEqual(hubMetrics.memory.maxBytes, 8 * 1024 ** 3);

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

      const hubPlayersRes = await fetch(`http://localhost:${HUB_PORT}/api/mc/players`);
      assert.strictEqual(hubPlayersRes.status, 200);
      const hubPlayers = await hubPlayersRes.json();
      assert.strictEqual(hubPlayers.ok, true);
      assert.strictEqual(hubPlayers.online, true);
      assert.strictEqual(hubPlayers.onlineCount, 2);

      const hubInfoRes = await fetch(`http://localhost:${HUB_PORT}/api/mc/info`);
      assert.strictEqual(hubInfoRes.status, 200);
      const hubInfo = await hubInfoRes.json();
      assert.strictEqual(hubInfo.ok, true);
      assert.strictEqual(hubInfo.port, 25565);

      const hubOffline = waitForMessage(hubWs, (m) => m.type === 'status' && m.online === false);
      const hubStopRes = await fetch(`http://localhost:${HUB_PORT}/api/mc/stop`, { method: 'POST' });
      assert.strictEqual(hubStopRes.status, 200);
      await hubOffline;

      hubWs.terminate();
    } finally {
      hubServer.closeAllConnections?.();
      await new Promise((resolve) => hubServer.close(resolve));
    }

    // 11. Verify endpoint, dynamic serverAddress config, RAM formatter, and player log parser in mc-card.js
    global.window = { location: { protocol: 'http:', hostname: 'localhost', host: 'localhost:3000' } };
    require('../public/js/mc-card.js');
    const defaultCfg = global.window.resolveMcBridgeConfig(null);
    assert.strictEqual(defaultCfg.serverAddress, '');
    assert.strictEqual(defaultCfg.hasExplicitServerAddress, false);

    const localCfg = global.window.resolveMcBridgeConfig({ dataset: { serverAddress: '192.168.1.50:25565' } });
    assert.strictEqual(localCfg.apiBase, 'http://localhost:3005');
    assert.strictEqual(localCfg.wsUrl, 'ws://localhost:3005');
    assert.strictEqual(localCfg.serverAddress, '192.168.1.50:25565');
    assert.strictEqual(localCfg.hasExplicitServerAddress, true);

    global.window.location = { protocol: 'https:', hostname: 'rgfamily.app', host: 'rgfamily.app' };
    global.window.MC_BRIDGE_CONFIG = { serverAddress: 'mc.custom.example' };
    const remoteCfg = global.window.resolveMcBridgeConfig(null);
    assert.strictEqual(remoteCfg.apiBase, '');
    assert.strictEqual(remoteCfg.wsUrl, 'wss://rgfamily.app/ws/mc');
    assert.strictEqual(remoteCfg.serverAddress, 'mc.custom.example');
    assert.strictEqual(remoteCfg.hasExplicitServerAddress, true);

    assert.deepStrictEqual(
      global.window.parseMcPlayerLogLine('[12:00:00] [Server thread/INFO]: Alex joined the game'),
      { event: 'join', name: 'Alex' }
    );
    assert.strictEqual(
      global.window.parseMcPlayerLogLine('[12:00:01] [Server thread/INFO]: <Alex> Steve joined the game'),
      null
    );

    assert.strictEqual(global.window.formatMcMemoryBytes(0), '0.00 GB');
    assert.strictEqual(global.window.formatMcMemoryBytes(512 * 1024 * 1024), '512 MB');
    assert.strictEqual(global.window.formatMcMemoryBytes(2.5 * 1024 ** 3), '2.50 GB');
    assert.strictEqual(
      global.window.formatMcMemoryBytes(6 * 1024 ** 3, { preferGb: true }),
      '6.00 GB'
    );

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
