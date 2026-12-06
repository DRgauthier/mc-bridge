'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const ALLOWED_RAM_OPTIONS = ['4G', '6G', '8G', '10G', '12G'];
const DEFAULT_RAM = '6G';
const MINECRAFT_USERNAME_RE = /^[A-Za-z0-9_]{3,16}$/;
const MOJANG_PROFILE_API = 'https://api.mojang.com/users/profiles/minecraft/';

/**
 * Normalize RAM inputs such as "6G", "6g", "6 GB", "6144M" into "<N>G" form.
 * Returns null if the value is not in ALLOWED_RAM_OPTIONS.
 */
function normalizeRamValue(input) {
  if (typeof input === 'number' && Number.isFinite(input)) {
    const candidate = `${Math.round(input)}G`;
    return ALLOWED_RAM_OPTIONS.includes(candidate) ? candidate : null;
  }
  if (typeof input !== 'string') return null;

  const trimmed = input.trim().toUpperCase();
  const gbMatch = trimmed.match(/^(\d+)\s*G(?:B)?$/);
  if (gbMatch) {
    const candidate = `${gbMatch[1]}G`;
    return ALLOWED_RAM_OPTIONS.includes(candidate) ? candidate : null;
  }

  const mbMatch = trimmed.match(/^(\d+)\s*M(?:B)?$/);
  if (mbMatch) {
    const mb = Number(mbMatch[1]);
    if (mb > 0 && mb % 1024 === 0) {
      const candidate = `${mb / 1024}G`;
      return ALLOWED_RAM_OPTIONS.includes(candidate) ? candidate : null;
    }
  }

  return null;
}

/**
 * Read current allocated RAM from run.bat (-Xmx / -Xms). Falls back to DEFAULT_RAM ("6G").
 */
async function readRamFromRunBat(runBatPath, defaultRam = DEFAULT_RAM) {
  try {
    const content = await fsp.readFile(runBatPath, 'utf8');
    const xmxMatch = content.match(/-Xmx(\d+[GM])/i);
    const xmsMatch = content.match(/-Xms(\d+[GM])/i);
    const raw = (xmxMatch && xmxMatch[1]) || (xmsMatch && xmsMatch[1]);
    if (!raw) return defaultRam;
    return normalizeRamValue(raw) || raw.toUpperCase();
  } catch (err) {
    if (err.code === 'ENOENT') {
      return defaultRam;
    }
    throw err;
  }
}

/**
 * Update -Xmx and -Xms flags inside run.bat atomically.
 * Creates a standard run.bat if it does not yet exist.
 */
async function updateRamInRunBat(runBatPath, requestedRam) {
  const normalized = normalizeRamValue(requestedRam);
  if (!normalized) {
    const err = new Error(`Invalid RAM value "${requestedRam}". Allowed values: ${ALLOWED_RAM_OPTIONS.join(', ')}.`);
    err.statusCode = 400;
    throw err;
  }

  let content;
  try {
    content = await fsp.readFile(runBatPath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') {
      content = `@echo off\r\njava -Xms${normalized} -Xmx${normalized} -jar server.jar nogui\r\n`;
    } else {
      throw err;
    }
  }

  let updated = content;
  const hasXmx = /-Xmx\d+[GM]/i.test(updated);
  const hasXms = /-Xms\d+[GM]/i.test(updated);

  if (hasXmx) {
    updated = updated.replace(/-Xmx\d+[GM]/gi, `-Xmx${normalized}`);
  }
  if (hasXms) {
    updated = updated.replace(/-Xms\d+[GM]/gi, `-Xms${normalized}`);
  }

  // If either flag was missing in an existing run.bat, inject it right after `java`
  if (!hasXmx && !hasXms) {
    if (/\bjava\b/i.test(updated)) {
      updated = updated.replace(/\bjava\b/i, `java -Xms${normalized} -Xmx${normalized}`);
    } else {
      updated = `@echo off\r\njava -Xms${normalized} -Xmx${normalized} -jar server.jar nogui\r\n`;
    }
  } else if (!hasXms && hasXmx) {
    updated = updated.replace(/-Xmx\d+[GM]/i, `-Xms${normalized} -Xmx${normalized}`);
  } else if (!hasXmx && hasXms) {
    updated = updated.replace(/-Xms\d+[GM]/i, `-Xms${normalized} -Xmx${normalized}`);
  }

  await atomicWriteFile(runBatPath, updated);
  return normalized;
}

/**
 * Format a 32-char Mojang hex UUID into standard 8-4-4-4-12 hyphenated form.
 */
function formatMojangUuid(rawUuid) {
  if (typeof rawUuid !== 'string') {
    throw new Error('Invalid UUID received from Mojang API.');
  }
  const clean = rawUuid.replace(/-/g, '').trim().toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(clean)) {
    throw new Error(`Unexpected UUID format from Mojang API: "${rawUuid}"`);
  }
  return [
    clean.slice(0, 8),
    clean.slice(8, 12),
    clean.slice(12, 16),
    clean.slice(16, 20),
    clean.slice(20, 32),
  ].join('-');
}

/**
 * Query the official Mojang API for a player's canonical username and UUID.
 */
async function lookupMojangProfile(username, fetchImpl = global.fetch) {
  const trimmed = typeof username === 'string' ? username.trim() : '';
  if (!MINECRAFT_USERNAME_RE.test(trimmed)) {
    const err = new Error('Username must be 3-16 characters (letters, numbers, underscores).');
    err.statusCode = 400;
    throw err;
  }

  const url = `${MOJANG_PROFILE_API}${encodeURIComponent(trimmed)}`;
  let res;
  try {
    res = await fetchImpl(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
  } catch (networkErr) {
    const err = new Error(`Failed to reach Mojang API: ${networkErr.message}`);
    err.statusCode = 502;
    throw err;
  }

  if (res.status === 204 || res.status === 404) {
    const err = new Error(`Minecraft player "${trimmed}" was not found on Mojang servers.`);
    err.statusCode = 404;
    throw err;
  }

  if (!res.ok) {
    const err = new Error(`Mojang API returned HTTP ${res.status}.`);
    err.statusCode = 502;
    throw err;
  }

  const data = await res.json();
  if (!data || !data.id || !data.name) {
    const err = new Error('Mojang API returned an incomplete player profile.');
    err.statusCode = 502;
    throw err;
  }

  return {
    uuid: formatMojangUuid(data.id),
    name: String(data.name),
  };
}

/**
 * Read player entries from whitelist.json. Returns [] if missing or empty.
 */
async function readWhitelist(whitelistPath) {
  try {
    const raw = await fsp.readFile(whitelistPath, 'utf8');
    if (!raw.trim()) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    if (err.code === 'ENOENT') {
      return [];
    }
    throw err;
  }
}

/**
 * Write player array atomically to whitelist.json.
 */
async function writeWhitelist(whitelistPath, entries) {
  await atomicWriteFile(whitelistPath, JSON.stringify(entries, null, 2) + '\n');
}

/**
 * Add a player to whitelist.json via Mojang UUID lookup.
 */
async function addWhitelistPlayer(whitelistPath, username, fetchImpl = global.fetch) {
  const trimmed = typeof username === 'string' ? username.trim() : '';
  if (!MINECRAFT_USERNAME_RE.test(trimmed)) {
    const err = new Error('Username must be 3-16 characters (letters, numbers, underscores).');
    err.statusCode = 400;
    throw err;
  }

  const list = await readWhitelist(whitelistPath);
  const existingByName = list.find(
    (entry) => entry && typeof entry.name === 'string' && entry.name.toLowerCase() === trimmed.toLowerCase()
  );
  if (existingByName) {
    const err = new Error(`Player "${existingByName.name}" is already on the whitelist.`);
    err.statusCode = 409;
    throw err;
  }

  const profile = await lookupMojangProfile(trimmed, fetchImpl);
  const existingByUuid = list.find(
    (entry) => entry && typeof entry.uuid === 'string' && entry.uuid.toLowerCase() === profile.uuid.toLowerCase()
  );
  if (existingByUuid) {
    const err = new Error(`Player "${profile.name}" is already on the whitelist.`);
    err.statusCode = 409;
    throw err;
  }

  const nextList = [...list, profile];
  await writeWhitelist(whitelistPath, nextList);
  return { player: profile, whitelist: nextList };
}

/**
 * Remove a player from whitelist.json by username (case-insensitive) or UUID.
 */
async function removeWhitelistPlayer(whitelistPath, nameOrUuid) {
  const target = typeof nameOrUuid === 'string' ? nameOrUuid.trim().toLowerCase() : '';
  if (!target) {
    const err = new Error('Player name is required.');
    err.statusCode = 400;
    throw err;
  }

  const list = await readWhitelist(whitelistPath);
  const index = list.findIndex(
    (entry) =>
      entry &&
      ((typeof entry.name === 'string' && entry.name.toLowerCase() === target) ||
        (typeof entry.uuid === 'string' && entry.uuid.toLowerCase() === target))
  );

  if (index === -1) {
    const err = new Error(`Player "${nameOrUuid}" was not found on the whitelist.`);
    err.statusCode = 404;
    throw err;
  }

  const [removed] = list.splice(index, 1);
  await writeWhitelist(whitelistPath, list);
  return { removed, whitelist: list };
}

async function atomicWriteFile(filePath, content) {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fsp.writeFile(tmpPath, content, 'utf8');
  await fsp.rename(tmpPath, filePath);
}

module.exports = {
  ALLOWED_RAM_OPTIONS,
  DEFAULT_RAM,
  normalizeRamValue,
  readRamFromRunBat,
  updateRamInRunBat,
  formatMojangUuid,
  lookupMojangProfile,
  readWhitelist,
  writeWhitelist,
  addWhitelistPlayer,
  removeWhitelistPlayer,
};
