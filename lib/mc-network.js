'use strict';

const fsp = require('fs').promises;
const os = require('os');
const path = require('path');

const DEFAULT_MC_PORT = 25565;

const VIRTUAL_IFACE_RE =
  /(?:^|[\s_-])(?:vethernet|wsl|docker|virbr|veth|vmnet|vmware|vbox|virtualbox|hyper-v|tailscale|zerotier|hamachi|nordlynx|wireguard|virtual|vpn|tunnel|loopback)(?:$|[\s_(-])|^(?:br-|wg\d+|utun\d*|tun\d+|tap\d+|lo\d*)$/i;

const PHYSICAL_IFACE_RE =
  /^(?:wi-?fi|wlan\d*|ethernet|local area connection|en\d+|eth\d+|enp|eno|ens|wlp)/i;

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', '0.0.0.0']);

function isIpv4Family(family) {
  return family === 'IPv4' || family === 4;
}

function isLinkLocalIpv4(address) {
  return address.startsWith('169.254.');
}

function isRfc1918_172(address) {
  const parts = address.split('.');
  if (parts.length !== 4 || parts[0] !== '172') return false;
  const second = Number(parts[1]);
  return Number.isInteger(second) && second >= 16 && second <= 31;
}

function isCgnatIpv4(address) {
  const parts = address.split('.');
  if (parts.length !== 4 || parts[0] !== '100') return false;
  const second = Number(parts[1]);
  return Number.isInteger(second) && second >= 64 && second <= 127;
}

function scoreNetworkCandidate(ifaceName, address) {
  let score = 0;

  if (address.startsWith('192.168.')) {
    score += 30;
  } else if (address.startsWith('10.')) {
    score += 20;
  } else if (isRfc1918_172(address)) {
    score += 15;
  } else if (isCgnatIpv4(address)) {
    score -= 10;
  } else {
    score += 5;
  }

  if (VIRTUAL_IFACE_RE.test(ifaceName)) {
    score -= 50;
  } else if (PHYSICAL_IFACE_RE.test(ifaceName)) {
    score += 15;
  }

  return score;
}

/**
 * Auto-detect the server computer's primary LAN IPv4 address from OS network
 * interfaces, preferring physical Ethernet/Wi-Fi LAN adapters over virtual
 * adapters (WSL, Hyper-V, Docker, VPNs, etc.).
 */
function detectLanIpv4(networkInterfaces = os.networkInterfaces()) {
  if (!networkInterfaces || typeof networkInterfaces !== 'object') {
    return null;
  }

  const candidates = [];
  for (const [ifaceName, entries] of Object.entries(networkInterfaces)) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (!entry || entry.internal || !isIpv4Family(entry.family)) continue;
      const address = typeof entry.address === 'string' ? entry.address.trim() : '';
      if (!address || LOOPBACK_HOSTS.has(address) || isLinkLocalIpv4(address)) continue;

      candidates.push({
        ifaceName,
        address,
        score: scoreNetworkCandidate(ifaceName, address),
      });
    }
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0].address;
}

/**
 * Read `server-ip` and `server-port` from server.properties when available.
 */
async function readServerNetworkProperties(serverDir) {
  if (!serverDir) return { serverIp: '', port: DEFAULT_MC_PORT };
  const propsPath = path.join(serverDir, 'server.properties');
  try {
    const content = await fsp.readFile(propsPath, 'utf8');
    let serverIp = '';
    let port = DEFAULT_MC_PORT;

    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq === -1) continue;
      const key = line.slice(0, eq).trim().toLowerCase();
      const val = line.slice(eq + 1).trim();

      if (key === 'server-ip' && val && !LOOPBACK_HOSTS.has(val.toLowerCase())) {
        serverIp = val;
      } else if (key === 'server-port') {
        const parsedPort = Number(val);
        if (Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535) {
          port = parsedPort;
        }
      }
    }

    return { serverIp, port };
  } catch (_err) {
    return { serverIp: '', port: DEFAULT_MC_PORT };
  }
}

function parseAddressParts(rawAddress, fallbackPort = DEFAULT_MC_PORT) {
  const trimmed = String(rawAddress || '').trim();
  if (!trimmed) return { host: null, port: fallbackPort };

  const lastColon = trimmed.lastIndexOf(':');
  if (lastColon > 0 && !trimmed.includes(']')) {
    const maybePort = Number(trimmed.slice(lastColon + 1));
    if (Number.isInteger(maybePort) && maybePort > 0 && maybePort <= 65535) {
      return {
        host: trimmed.slice(0, lastColon),
        port: maybePort,
      };
    }
  }

  return { host: trimmed, port: fallbackPort };
}

/**
 * Resolve the Minecraft server's connectable address on the host machine without
 * requiring any hardcoded IP in source code.
 *
 * Resolution order:
 *   1. Explicit `envAddress` (MC_SERVER_ADDRESS in untracked local .env)
 *   2. Explicit non-loopback `envHost` (MC_SERVER_HOST) + port
 *   3. Non-empty `server-ip` in server.properties + port
 *   4. Auto-detected LAN IPv4 from `os.networkInterfaces()` + port (from MC_SERVER_PORT / server.properties / 25565)
 */
async function resolveServerAddressInfo({
  envAddress = '',
  envHost = '',
  envPort = 0,
  serverDir = '',
  networkInterfaces = os.networkInterfaces(),
} = {}) {
  const props = await readServerNetworkProperties(serverDir);
  const parsedEnvPort = Number(envPort);
  const port =
    Number.isInteger(parsedEnvPort) && parsedEnvPort > 0 && parsedEnvPort <= 65535
      ? parsedEnvPort
      : props.port || DEFAULT_MC_PORT;

  const trimmedEnvAddress = typeof envAddress === 'string' ? envAddress.trim() : '';
  if (trimmedEnvAddress) {
    const parts = parseAddressParts(trimmedEnvAddress, port);
    return {
      serverAddress: trimmedEnvAddress,
      host: parts.host,
      port: parts.port,
      source: 'env',
    };
  }

  const trimmedEnvHost = typeof envHost === 'string' ? envHost.trim() : '';
  if (trimmedEnvHost && !LOOPBACK_HOSTS.has(trimmedEnvHost.toLowerCase())) {
    return {
      serverAddress: `${trimmedEnvHost}:${port}`,
      host: trimmedEnvHost,
      port,
      source: 'env',
    };
  }

  if (props.serverIp) {
    return {
      serverAddress: `${props.serverIp}:${port}`,
      host: props.serverIp,
      port,
      source: 'server.properties',
    };
  }

  const lanIp = detectLanIpv4(networkInterfaces);
  if (lanIp) {
    return {
      serverAddress: `${lanIp}:${port}`,
      host: lanIp,
      port,
      source: 'auto-lan',
    };
  }

  return {
    serverAddress: null,
    host: null,
    port,
    source: 'unavailable',
  };
}

module.exports = {
  DEFAULT_MC_PORT,
  detectLanIpv4,
  readServerNetworkProperties,
  resolveServerAddressInfo,
};
