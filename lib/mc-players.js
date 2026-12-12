'use strict';

const fsp = require('fs').promises;
const net = require('net');
const path = require('path');

const DEFAULT_MC_HOST = '127.0.0.1';
const DEFAULT_MC_PORT = 25565;
const ANONYMOUS_UUID = '00000000-0000-0000-0000-000000000000';

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1b\[[0-9;]*m/g;
const LOG_PREFIX_RE = /^(?:\[[^\]]+\]\s*)+:\s*(.+)$/;
const PLAYER_JOIN_RE = /^([A-Za-z0-9_]{2,16}) joined the game$/;
const PLAYER_LEAVE_RE = /^([A-Za-z0-9_]{2,16}) left the game$/;
const PLAYER_LIST_RE = /^There are (\d+)(?:\s+of a max of\s+|\s*\/\s*)(\d+) players online:(.*)$/i;
const PLAYER_ENTRY_RE = /^([A-Za-z0-9_]{2,16})(?:\s*\(([0-9a-fA-F-]{32,36})\))?$/;
const SERVER_RESET_RE = /^(?:Stopping the server|Stopping server|Starting minecraft server version\b)/i;

/**
 * Encode a 32-bit integer as a Minecraft protocol VarInt.
 */
function encodeVarInt(value) {
  let v = value >>> 0;
  const bytes = [];
  while (true) {
    if ((v & ~0x7f) === 0) {
      bytes.push(v);
      return Buffer.from(bytes);
    }
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
}

/**
 * Decode a Minecraft protocol VarInt from `buffer` starting at `offset`.
 * Returns null if more bytes are needed.
 */
function decodeVarInt(buffer, offset = 0) {
  let numRead = 0;
  let result = 0;
  while (true) {
    if (offset + numRead >= buffer.length) return null;
    const byte = buffer[offset + numRead];
    result |= (byte & 0x7f) << (7 * numRead);
    numRead += 1;
    if (numRead > 5) {
      throw new Error('Malformed VarInt in Minecraft status response');
    }
    if ((byte & 0x80) === 0) {
      return { value: result, length: numRead };
    }
  }
}

function buildSlpHandshakePacket(host, port) {
  const hostBuf = Buffer.from(String(host || DEFAULT_MC_HOST), 'utf8');
  const portBuf = Buffer.alloc(2);
  portBuf.writeUInt16BE(Number(port) || DEFAULT_MC_PORT, 0);

  const payload = Buffer.concat([
    encodeVarInt(0x00), // Packet ID: Handshake
    encodeVarInt(0), // Protocol version (0 is accepted for status ping across versions)
    encodeVarInt(hostBuf.length),
    hostBuf,
    portBuf,
    encodeVarInt(1), // Next state: 1 (Status)
  ]);

  return Buffer.concat([encodeVarInt(payload.length), payload]);
}

function buildSlpStatusRequestPacket() {
  return Buffer.from([0x01, 0x00]);
}

function isAnonymousSamplePlayer(entry) {
  if (!entry || typeof entry !== 'object') return true;
  const name = typeof entry.name === 'string' ? entry.name.trim() : '';
  const id = typeof entry.id === 'string' ? entry.id.trim().toLowerCase() : '';
  if (!name) return true;
  if (id === ANONYMOUS_UUID || name.toLowerCase() === 'anonymous player') return true;
  return false;
}

/**
 * Query a Minecraft Java Edition server using the built-in Server List Ping (SLP) protocol.
 * Zero console spam and returns authoritative online count, max slots, and player sample.
 */
function queryMinecraftServerStatus({
  host = DEFAULT_MC_HOST,
  port = DEFAULT_MC_PORT,
  timeoutMs = 2000,
} = {}) {
  return new Promise((resolve, reject) => {
    const targetPort = Number(port) || DEFAULT_MC_PORT;
    const socket = net.createConnection({ host, port: targetPort });
    let chunks = Buffer.alloc(0);
    let settled = false;

    const finish = (err, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (err) reject(err);
      else resolve(result);
    };

    const timer = setTimeout(() => {
      finish(new Error(`Minecraft status ping timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    socket.on('connect', () => {
      try {
        socket.write(
          Buffer.concat([buildSlpHandshakePacket(host, targetPort), buildSlpStatusRequestPacket()])
        );
      } catch (err) {
        finish(err);
      }
    });

    socket.on('data', (chunk) => {
      chunks = Buffer.concat([chunks, chunk]);
      try {
        const packetLen = decodeVarInt(chunks, 0);
        if (!packetLen) return;
        const packetStart = packetLen.length;
        if (chunks.length < packetStart + packetLen.value) return;

        const packetId = decodeVarInt(chunks, packetStart);
        if (!packetId || packetId.value !== 0x00) {
          return finish(new Error(`Unexpected Minecraft status packet ID: ${packetId?.value}`));
        }

        const strLenOffset = packetStart + packetId.length;
        const strLen = decodeVarInt(chunks, strLenOffset);
        if (!strLen) return;

        const jsonStart = strLenOffset + strLen.length;
        const jsonEnd = jsonStart + strLen.value;
        if (chunks.length < jsonEnd) return;

        const jsonStr = chunks.subarray(jsonStart, jsonEnd).toString('utf8');
        const parsed = JSON.parse(jsonStr);

        const rawPlayers = parsed && typeof parsed.players === 'object' ? parsed.players : {};
        const onlineCount = Number.isFinite(Number(rawPlayers.online))
          ? Math.max(0, Number(rawPlayers.online))
          : 0;
        const maxPlayers = Number.isFinite(Number(rawPlayers.max))
          ? Math.max(0, Number(rawPlayers.max))
          : null;

        const sample = Array.isArray(rawPlayers.sample)
          ? rawPlayers.sample
              .filter((entry) => !isAnonymousSamplePlayer(entry))
              .map((entry) => ({
                name: String(entry.name).trim(),
                uuid: typeof entry.id === 'string' && entry.id.trim() ? entry.id.trim() : null,
              }))
          : [];

        finish(null, {
          online: true,
          onlineCount,
          maxPlayers,
          sample,
          version: parsed?.version?.name ? String(parsed.version.name) : null,
          timestamp: Date.now(),
        });
      } catch (err) {
        finish(err);
      }
    });

    socket.on('error', (err) => finish(err));
    socket.on('end', () => {
      if (!settled) {
        finish(new Error('Minecraft server closed connection before sending status response'));
      }
    });
  });
}

/**
 * Read `server-port` (and `max-players`) from server.properties if available.
 */
async function readServerPropertiesInfo(serverDir) {
  if (!serverDir) return { port: DEFAULT_MC_PORT, maxPlayers: null };
  const propsPath = path.join(serverDir, 'server.properties');
  try {
    const content = await fsp.readFile(propsPath, 'utf8');
    let port = DEFAULT_MC_PORT;
    let maxPlayers = null;

    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq === -1) continue;
      const key = line.slice(0, eq).trim().toLowerCase();
      const val = line.slice(eq + 1).trim();
      if (key === 'server-port') {
        const parsedPort = Number(val);
        if (Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535) {
          port = parsedPort;
        }
      } else if (key === 'max-players') {
        const parsedMax = Number(val);
        if (Number.isInteger(parsedMax) && parsedMax > 0) {
          maxPlayers = parsedMax;
        }
      }
    }

    return { port, maxPlayers };
  } catch (_err) {
    return { port: DEFAULT_MC_PORT, maxPlayers: null };
  }
}

/**
 * Parse a single Minecraft server console log line for player join/leave/list events.
 * Ignores player chat lines (`<Player> ...`) and command echoes (`> ...`).
 */
function parsePlayerLogLine(rawLine) {
  if (typeof rawLine !== 'string' || !rawLine.trim()) return null;
  const cleaned = rawLine.replace(ANSI_ESCAPE_RE, '').trim();
  const prefixMatch = cleaned.match(LOG_PREFIX_RE);
  if (!prefixMatch) return null;

  const body = prefixMatch[1].trim();
  if (!body) return null;

  const joinMatch = body.match(PLAYER_JOIN_RE);
  if (joinMatch) {
    return { event: 'join', name: joinMatch[1] };
  }

  const leaveMatch = body.match(PLAYER_LEAVE_RE);
  if (leaveMatch) {
    return { event: 'leave', name: leaveMatch[1] };
  }

  const listMatch = body.match(PLAYER_LIST_RE);
  if (listMatch) {
    const onlineCount = Number(listMatch[1]);
    const maxPlayers = Number(listMatch[2]);
    const namesRaw = (listMatch[3] || '').trim();
    const players = [];
    if (namesRaw) {
      for (const token of namesRaw.split(',')) {
        const entryMatch = token.trim().match(PLAYER_ENTRY_RE);
        if (entryMatch) {
          players.push({
            name: entryMatch[1],
            uuid: entryMatch[2] || null,
          });
        }
      }
    }
    return {
      event: 'list',
      onlineCount: Number.isFinite(onlineCount) ? onlineCount : players.length,
      maxPlayers: Number.isFinite(maxPlayers) ? maxPlayers : null,
      players,
    };
  }

  if (SERVER_RESET_RE.test(body)) {
    return { event: 'reset' };
  }

  return null;
}

/**
 * Stateful tracker that reconciles live console join/leave/list events with
 * optional Minecraft Server List Ping (SLP) snapshots.
 */
function createPlayerTracker() {
  const playersByKey = new Map(); // lowercase name -> { name, uuid, joinedAt }
  let maxPlayers = null;
  let lastOnlineCount = 0;
  let lastSource = 'console';
  let updatedAt = Date.now();

  function upsertPlayer(name, uuid = null) {
    if (!name) return false;
    const key = name.toLowerCase();
    const existing = playersByKey.get(key);
    if (existing) {
      let changed = false;
      if (existing.name !== name) {
        existing.name = name;
        changed = true;
      }
      if (uuid && existing.uuid !== uuid) {
        existing.uuid = uuid;
        changed = true;
      }
      return changed;
    }
    playersByKey.set(key, {
      name,
      uuid: uuid || null,
      joinedAt: Date.now(),
    });
    return true;
  }

  function removePlayer(name) {
    if (!name) return false;
    return playersByKey.delete(name.toLowerCase());
  }

  function clear() {
    const hadPlayers = playersByKey.size > 0 || lastOnlineCount > 0;
    playersByKey.clear();
    lastOnlineCount = 0;
    updatedAt = Date.now();
    return hadPlayers;
  }

  function processLine(line) {
    const parsed = parsePlayerLogLine(line);
    if (!parsed) return false;

    if (parsed.event === 'reset') {
      return clear();
    }

    if (parsed.event === 'join') {
      const changed = upsertPlayer(parsed.name);
      lastOnlineCount = Math.max(playersByKey.size, lastOnlineCount);
      if (playersByKey.size > lastOnlineCount) lastOnlineCount = playersByKey.size;
      lastSource = 'console';
      updatedAt = Date.now();
      return changed;
    }

    if (parsed.event === 'leave') {
      const removed = removePlayer(parsed.name);
      lastOnlineCount = playersByKey.size;
      lastSource = 'console';
      updatedAt = Date.now();
      return removed;
    }

    if (parsed.event === 'list') {
      const nextKeys = new Set();
      for (const entry of parsed.players) {
        nextKeys.add(entry.name.toLowerCase());
        upsertPlayer(entry.name, entry.uuid);
      }
      for (const key of Array.from(playersByKey.keys())) {
        if (!nextKeys.has(key)) {
          playersByKey.delete(key);
        }
      }
      if (parsed.maxPlayers !== null) {
        maxPlayers = parsed.maxPlayers;
      }
      lastOnlineCount = Math.max(parsed.onlineCount, playersByKey.size);
      lastSource = 'console';
      updatedAt = Date.now();
      return true;
    }

    return false;
  }

  function processHistory(lines) {
    clear();
    if (!Array.isArray(lines)) return false;
    let changed = false;
    for (const item of lines) {
      const text =
        typeof item === 'string'
          ? item
          : item && typeof item === 'object'
            ? item.line ?? item.message ?? item.text ?? item.data ?? ''
            : '';
      if (processLine(String(text))) {
        changed = true;
      }
    }
    return changed;
  }

  function applyServerPing(ping) {
    if (!ping || typeof ping !== 'object') return false;
    if (Number.isFinite(ping.maxPlayers) && ping.maxPlayers > 0) {
      maxPlayers = ping.maxPlayers;
    }

    const pingOnline = Number.isFinite(ping.onlineCount) ? Math.max(0, ping.onlineCount) : 0;
    const sample = Array.isArray(ping.sample) ? ping.sample : [];

    if (pingOnline === 0) {
      playersByKey.clear();
      lastOnlineCount = 0;
      lastSource = 'slp';
      updatedAt = Date.now();
      return true;
    }

    // If SLP sample lists every online player, treat it as authoritative
    if (sample.length > 0 && sample.length === pingOnline) {
      const nextKeys = new Set();
      for (const entry of sample) {
        nextKeys.add(entry.name.toLowerCase());
        upsertPlayer(entry.name, entry.uuid);
      }
      for (const key of Array.from(playersByKey.keys())) {
        if (!nextKeys.has(key)) {
          playersByKey.delete(key);
        }
      }
    } else {
      // Otherwise merge any discovered sample players without dropping known console-tracked ones
      for (const entry of sample) {
        upsertPlayer(entry.name, entry.uuid);
      }
      // If tracked list somehow exceeds authoritative SLP count, keep sample players if available
      if (playersByKey.size > pingOnline && sample.length > 0) {
        const sampleKeys = new Set(sample.map((p) => p.name.toLowerCase()));
        for (const key of Array.from(playersByKey.keys())) {
          if (!sampleKeys.has(key) && playersByKey.size > pingOnline) {
            playersByKey.delete(key);
          }
        }
      }
    }

    lastOnlineCount = pingOnline;
    lastSource = 'slp';
    updatedAt = Date.now();
    return true;
  }

  function getSnapshot({ online = true } = {}) {
    if (!online) {
      return {
        online: false,
        players: [],
        onlineCount: 0,
        maxPlayers,
        source: 'offline',
        timestamp: Date.now(),
      };
    }

    const players = Array.from(playersByKey.values())
      .map((entry) => ({
        name: entry.name,
        ...(entry.uuid ? { uuid: entry.uuid } : {}),
      }))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

    return {
      online: true,
      players,
      onlineCount: Math.max(players.length, lastOnlineCount),
      maxPlayers,
      source: lastSource,
      timestamp: updatedAt,
    };
  }

  return {
    processLine,
    processHistory,
    applyServerPing,
    clear,
    getSnapshot,
  };
}

/**
 * Create a cached/deduplicated player sampler that queries SLP on the Minecraft
 * server port and merges it with console-tracked players.
 */
function createPlayerSampler(getOptions, { cacheTtlMs = 2000 } = {}) {
  let cachedValue = null;
  let cachedKey = '';
  let cachedAt = 0;
  let inFlight = null;

  return async function sample({ force = false } = {}) {
    const opts = typeof getOptions === 'function' ? getOptions() : (getOptions || {});
    const online = opts.online;
    const tracker = opts.tracker || null;

    if (online === false) {
      if (tracker) tracker.clear();
      return tracker
        ? tracker.getSnapshot({ online: false })
        : {
            online: false,
            players: [],
            onlineCount: 0,
            maxPlayers: null,
            source: 'offline',
            timestamp: Date.now(),
          };
    }

    const host = opts.host || DEFAULT_MC_HOST;
    let port = Number(opts.port) || 0;
    if (!port && opts.serverDir) {
      const info = await readServerPropertiesInfo(opts.serverDir);
      port = info.port;
    }
    if (!port) port = DEFAULT_MC_PORT;

    const cacheKey = `${online}|${host}:${port}`;
    const now = Date.now();
    if (!force && cachedValue && cachedKey === cacheKey && now - cachedAt < cacheTtlMs) {
      return cachedValue;
    }
    if (inFlight) return inFlight;

    inFlight = (async () => {
      const pingFn = opts.queryServerStatus || queryMinecraftServerStatus;
      try {
        const ping = await pingFn({ host, port, timeoutMs: opts.timeoutMs || 1500 });
        if (tracker) {
          tracker.applyServerPing(ping);
          return tracker.getSnapshot({ online: true });
        }
        return {
          online: true,
          players: ping.sample || [],
          onlineCount: ping.onlineCount,
          maxPlayers: ping.maxPlayers,
          source: 'slp',
          timestamp: ping.timestamp || Date.now(),
        };
      } catch (_err) {
        if (tracker) {
          return tracker.getSnapshot({ online: Boolean(online) });
        }
        return {
          online: Boolean(online),
          players: [],
          onlineCount: 0,
          maxPlayers: null,
          source: 'unavailable',
          timestamp: Date.now(),
        };
      }
    })()
      .then((result) => {
        cachedValue = result;
        cachedKey = cacheKey;
        cachedAt = Date.now();
        return result;
      })
      .finally(() => {
        inFlight = null;
      });

    return inFlight;
  };
}

module.exports = {
  DEFAULT_MC_HOST,
  DEFAULT_MC_PORT,
  encodeVarInt,
  decodeVarInt,
  buildSlpHandshakePacket,
  buildSlpStatusRequestPacket,
  queryMinecraftServerStatus,
  readServerPropertiesInfo,
  parsePlayerLogLine,
  createPlayerTracker,
  createPlayerSampler,
};
