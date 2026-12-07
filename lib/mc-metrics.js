'use strict';

const { execFile } = require('child_process');
const path = require('path');
const { DEFAULT_RAM, readRamFromRunBat } = require('./mc-server-files');

const UNIT_MULTIPLIERS = {
  B: 1,
  K: 1024,
  KB: 1024,
  M: 1024 * 1024,
  MB: 1024 * 1024,
  G: 1024 * 1024 * 1024,
  GB: 1024 * 1024 * 1024,
  T: 1024 * 1024 * 1024 * 1024,
  TB: 1024 * 1024 * 1024 * 1024,
};

const MC_CMDLINE_HINTS = [
  /server\.jar/i,
  /minecraft[_-]?server/i,
  /paper[\w.-]*\.jar/i,
  /spigot[\w.-]*\.jar/i,
  /fabric-server/i,
  /forge[\w.-]*\.jar/i,
  /purpur[\w.-]*\.jar/i,
  /@user_jvm_args\.txt/i,
  /\bnogui\b/i,
];

function execFileAsync(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      {
        timeout: options.timeout ?? 3000,
        maxBuffer: options.maxBuffer ?? 1024 * 1024,
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        if (err) {
          err.stdout = stdout;
          err.stderr = stderr;
          return reject(err);
        }
        resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
      }
    );
  });
}

/**
 * Convert a JVM memory size token like "6G", "6144M", "23192K", or "128 MB" into bytes.
 */
function parseSizeToBytes(input) {
  if (typeof input === 'number' && Number.isFinite(input) && input >= 0) {
    return Math.round(input);
  }
  if (typeof input !== 'string') return null;

  const match = input.trim().toUpperCase().match(/^(\d+(?:\.\d+)?)\s*([KMGT]?B?)$/);
  if (!match) return null;

  const value = Number(match[1]);
  const unit = match[2] || 'B';
  const mult = UNIT_MULTIPLIERS[unit];
  if (!Number.isFinite(value) || !mult) return null;
  return Math.round(value * mult);
}

/**
 * Extract the assigned maximum heap (-Xmx) in bytes from a Java command line.
 */
function extractXmxFromCommandLine(commandLine) {
  if (typeof commandLine !== 'string' || !commandLine) return null;
  // Take the last -Xmx flag if multiple exist (JVM uses the last one)
  const matches = [...commandLine.matchAll(/-Xmx(\d+(?:\.\d+)?[KMGT]?)/gi)];
  if (matches.length === 0) return null;
  return parseSizeToBytes(matches[matches.length - 1][1]);
}

/**
 * Parse `jcmd <pid> GC.heap_info` output across G1GC, ZGC (classic & generational),
 * ParallelGC, SerialGC, and Shenandoah.
 */
function parseJcmdHeapInfo(output) {
  if (typeof output !== 'string' || !output.trim()) return null;

  // 1. ZGC / Generational ZGC:
  //    " ZHeap           used 28M, capacity 64M, max capacity 128M"
  const zgcMatch = output.match(
    /ZHeap\s+used\s+(\d+(?:\.\d+)?[KMGT]?B?),\s*capacity\s+(\d+(?:\.\d+)?[KMGT]?B?),\s*max capacity\s+(\d+(?:\.\d+)?[KMGT]?B?)/i
  );
  if (zgcMatch) {
    const usedBytes = parseSizeToBytes(zgcMatch[1]);
    const committedBytes = parseSizeToBytes(zgcMatch[2]);
    const maxBytes = parseSizeToBytes(zgcMatch[3]);
    if (usedBytes !== null) {
      return { usedBytes, committedBytes, maxBytes, gcType: 'ZGC' };
    }
  }

  // 2. G1GC (default in Java 9 - Java 26):
  //    " garbage-first heap   total 67584K, used 23192K [0x00000000f8000000, 0x0000000100000000)"
  const g1Match = output.match(
    /garbage-first heap\s+total\s+(\d+(?:\.\d+)?[KMGT]?B?),\s*used\s+(\d+(?:\.\d+)?[KMGT]?B?)(?:\s*\[0x([0-9a-f]+),\s*0x([0-9a-f]+)\))?/i
  );
  if (g1Match) {
    const committedBytes = parseSizeToBytes(g1Match[1]);
    const usedBytes = parseSizeToBytes(g1Match[2]);
    let maxBytes = null;
    if (g1Match[3] && g1Match[4]) {
      try {
        const diff = BigInt(`0x${g1Match[4]}`) - BigInt(`0x${g1Match[3]}`);
        if (diff > 0n && diff <= BigInt(Number.MAX_SAFE_INTEGER)) {
          maxBytes = Number(diff);
        }
      } catch (_err) {
        maxBytes = null;
      }
    }
    if (usedBytes !== null) {
      return { usedBytes, committedBytes, maxBytes, gcType: 'G1GC' };
    }
  }

  // 3. Shenandoah GC:
  //    " Shenandoah Heap ... total 65536K, used 20480K" or "128M max, 64M soft max, 64M committed, 24M used"
  const shenMaxMatch = output.match(
    /Shenandoah[\s\S]*?(\d+(?:\.\d+)?[KMGT]?B?)\s+max[\s\S]*?(\d+(?:\.\d+)?[KMGT]?B?)\s+committed[\s\S]*?(\d+(?:\.\d+)?[KMGT]?B?)\s+used/i
  );
  if (shenMaxMatch) {
    const maxBytes = parseSizeToBytes(shenMaxMatch[1]);
    const committedBytes = parseSizeToBytes(shenMaxMatch[2]);
    const usedBytes = parseSizeToBytes(shenMaxMatch[3]);
    if (usedBytes !== null) {
      return { usedBytes, committedBytes, maxBytes, gcType: 'Shenandoah' };
    }
  }

  // 4. ParallelGC: PSYoungGen + ParOldGen
  const psYoung = output.match(
    /PSYoungGen\s+total\s+(\d+(?:\.\d+)?[KMGT]?B?),\s*used\s+(\d+(?:\.\d+)?[KMGT]?B?)/i
  );
  const psOld = output.match(
    /ParOldGen\s+total\s+(\d+(?:\.\d+)?[KMGT]?B?),\s*used\s+(\d+(?:\.\d+)?[KMGT]?B?)/i
  );
  if (psYoung && psOld) {
    const yCommitted = parseSizeToBytes(psYoung[1]) || 0;
    const yUsed = parseSizeToBytes(psYoung[2]) || 0;
    const oCommitted = parseSizeToBytes(psOld[1]) || 0;
    const oUsed = parseSizeToBytes(psOld[2]) || 0;
    return {
      usedBytes: yUsed + oUsed,
      committedBytes: yCommitted + oCommitted,
      maxBytes: null,
      gcType: 'ParallelGC',
    };
  }

  // 5. SerialGC: def new generation + tenured generation
  const serialNew = output.match(
    /def new generation\s+total\s+(\d+(?:\.\d+)?[KMGT]?B?),\s*used\s+(\d+(?:\.\d+)?[KMGT]?B?)/i
  );
  const serialOld = output.match(
    /tenured generation\s+total\s+(\d+(?:\.\d+)?[KMGT]?B?),\s*used\s+(\d+(?:\.\d+)?[KMGT]?B?)/i
  );
  if (serialNew && serialOld) {
    const nCommitted = parseSizeToBytes(serialNew[1]) || 0;
    const nUsed = parseSizeToBytes(serialNew[2]) || 0;
    const oCommitted = parseSizeToBytes(serialOld[1]) || 0;
    const oUsed = parseSizeToBytes(serialOld[2]) || 0;
    return {
      usedBytes: nUsed + oUsed,
      committedBytes: nCommitted + oCommitted,
      maxBytes: null,
      gcType: 'SerialGC',
    };
  }

  return null;
}

function isJavaProcessName(nameOrCmd) {
  if (!nameOrCmd) return false;
  return /(?:^|[/\\])javaw?(?:\.exe)?(?:\s|$)/i.test(String(nameOrCmd).trim());
}

function matchesMinecraftCommand(commandLine, serverDir) {
  if (!commandLine) return false;
  if (serverDir) {
    const normalizedDir = path.resolve(serverDir).toLowerCase();
    if (commandLine.toLowerCase().includes(normalizedDir)) {
      return true;
    }
  }
  return MC_CMDLINE_HINTS.some((re) => re.test(commandLine));
}

function findDescendantJavaProcess(processes, rootPid) {
  const byPid = new Map();
  const childrenByParent = new Map();

  for (const proc of processes) {
    byPid.set(proc.pid, proc);
    if (!childrenByParent.has(proc.ppid)) {
      childrenByParent.set(proc.ppid, []);
    }
    childrenByParent.get(proc.ppid).push(proc);
  }

  const start = byPid.get(rootPid);
  if (start && isJavaProcessName(start.name || start.commandLine)) {
    return start;
  }

  const queue = [rootPid];
  const visited = new Set([rootPid]);
  while (queue.length > 0) {
    const current = queue.shift();
    const children = childrenByParent.get(current) || [];
    for (const child of children) {
      if (visited.has(child.pid)) continue;
      visited.add(child.pid);
      if (isJavaProcessName(child.name || child.commandLine)) {
        return child;
      }
      queue.push(child.pid);
    }
  }

  return null;
}

async function listProcessesWindows(execImpl = execFileAsync) {
  const psScript = [
    "$procs = Get-CimInstance Win32_Process -Filter \"Name='java.exe' OR Name='javaw.exe' OR Name='cmd.exe'\" |",
    'Select-Object ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine,WorkingSetSize,PrivatePageCount;',
    'if ($null -eq $procs) { "[]" } else { @($procs) | ConvertTo-Json -Compress }',
  ].join(' ');

  const { stdout } = await execImpl(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', psScript],
    { timeout: 3500 }
  );

  const trimmed = stdout.trim();
  if (!trimmed) return [];
  const parsed = JSON.parse(trimmed);
  const items = Array.isArray(parsed) ? parsed : [parsed];

  return items
    .filter((item) => item && Number.isFinite(Number(item.ProcessId)))
    .map((item) => ({
      pid: Number(item.ProcessId),
      ppid: Number(item.ParentProcessId) || 0,
      name: String(item.Name || ''),
      executablePath: item.ExecutablePath ? String(item.ExecutablePath) : '',
      commandLine: String(item.CommandLine || ''),
      workingSetBytes: Number(item.WorkingSetSize) || 0,
      privateBytes: Number(item.PrivatePageCount) || 0,
    }));
}

async function listProcessesPosix(execImpl = execFileAsync) {
  const { stdout } = await execImpl('ps', ['-eo', 'pid=,ppid=,rss=,args='], { timeout: 2500 });
  const lines = stdout.split(/\r?\n/);
  const processes = [];

  for (const line of lines) {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/);
    if (!match) continue;
    const commandLine = match[4];
    const firstToken = commandLine.split(/\s+/)[0] || '';
    const baseName = path.basename(firstToken);
    processes.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      name: baseName,
      executablePath: firstToken.includes('/') ? firstToken : '',
      commandLine,
      workingSetBytes: Number(match[3]) * 1024,
      privateBytes: Number(match[3]) * 1024,
    });
  }

  return processes;
}

/**
 * Locate the running Minecraft Java server process.
 * Handles `run.bat` -> `cmd.exe` -> `java.exe` parent-child chains on Windows
 * as well as direct `java` processes on Windows, Linux, and macOS.
 */
async function findMinecraftJavaProcess({ pid = null, serverDir = '', platform = process.platform, execImpl = execFileAsync } = {}) {
  let processes;
  try {
    processes =
      platform === 'win32'
        ? await listProcessesWindows(execImpl)
        : await listProcessesPosix(execImpl);
  } catch (_err) {
    return null;
  }

  const numericPid = Number(pid);
  if (Number.isInteger(numericPid) && numericPid > 0) {
    const descendant = findDescendantJavaProcess(processes, numericPid);
    if (descendant) return descendant;
  }

  const javaProcesses = processes.filter((p) => isJavaProcessName(p.name || p.commandLine));
  if (javaProcesses.length === 0) return null;

  // Prefer Java process explicitly matching serverDir or Minecraft server jar flags
  const matched = javaProcesses.filter((p) => matchesMinecraftCommand(p.commandLine, serverDir));
  if (matched.length > 0) {
    // Prefer the one with an explicit -Xmx flag or largest working set
    matched.sort((a, b) => {
      const aHasXmx = extractXmxFromCommandLine(a.commandLine) ? 1 : 0;
      const bHasXmx = extractXmxFromCommandLine(b.commandLine) ? 1 : 0;
      if (aHasXmx !== bHasXmx) return bHasXmx - aHasXmx;
      return (b.workingSetBytes || 0) - (a.workingSetBytes || 0);
    });
    return matched[0];
  }

  return null;
}

/**
 * Probe exact JVM heap utilization using `jcmd <pid> GC.heap_info`.
 * Checks sibling jcmd binary next to javaExecutablePath first, then falls back to PATH.
 */
async function probeJavaHeapWithJcmd(pid, javaExecutablePath = '', { platform = process.platform, execImpl = execFileAsync } = {}) {
  const candidates = [];
  if (javaExecutablePath) {
    const binDir = path.dirname(javaExecutablePath);
    const jcmdName = platform === 'win32' ? 'jcmd.exe' : 'jcmd';
    candidates.push(path.join(binDir, jcmdName));
  }
  candidates.push(platform === 'win32' ? 'jcmd.exe' : 'jcmd');

  const tried = new Set();
  for (const jcmdBin of candidates) {
    if (tried.has(jcmdBin)) continue;
    tried.add(jcmdBin);
    try {
      const { stdout } = await execImpl(jcmdBin, [String(pid), 'GC.heap_info'], { timeout: 2500 });
      const parsed = parseJcmdHeapInfo(stdout);
      if (parsed && parsed.usedBytes !== null) {
        return parsed;
      }
    } catch (_err) {
      // Try next candidate
    }
  }

  return null;
}

function computeUtilizationPercent(usedBytes, maxBytes) {
  if (!Number.isFinite(usedBytes) || !Number.isFinite(maxBytes) || maxBytes <= 0) {
    return null;
  }
  const raw = (usedBytes / maxBytes) * 100;
  return Math.min(100, Math.max(0, Math.round(raw * 10) / 10));
}

/**
 * Sample live RAM utilization for the Minecraft Java server out of its assigned pool (-Xmx).
 */
async function sampleMinecraftMemory({
  pid = null,
  serverDir = '',
  runBatPath = '',
  fallbackMaxRam = DEFAULT_RAM,
  online = null,
  platform = process.platform,
  execImpl = execFileAsync,
} = {}) {
  const resolvedRunBat = runBatPath || (serverDir ? path.join(serverDir, 'run.bat') : '');
  let configuredRam = fallbackMaxRam || DEFAULT_RAM;
  if (resolvedRunBat) {
    try {
      configuredRam = await readRamFromRunBat(resolvedRunBat, configuredRam);
    } catch (_err) {
      // Keep fallbackMaxRam
    }
  }
  const configuredMaxBytes = parseSizeToBytes(configuredRam) || parseSizeToBytes(DEFAULT_RAM);

  if (online === false) {
    return {
      available: true,
      online: false,
      pid: null,
      usedBytes: 0,
      committedBytes: 0,
      maxBytes: configuredMaxBytes,
      percent: 0,
      source: 'offline',
      gcType: null,
      timestamp: Date.now(),
    };
  }

  const proc = await findMinecraftJavaProcess({ pid, serverDir, platform, execImpl });
  if (!proc) {
    return {
      available: false,
      online: Boolean(online),
      pid: null,
      usedBytes: null,
      committedBytes: null,
      maxBytes: configuredMaxBytes,
      percent: null,
      source: 'unavailable',
      gcType: null,
      timestamp: Date.now(),
    };
  }

  const cmdXmxBytes = extractXmxFromCommandLine(proc.commandLine);
  const heap = await probeJavaHeapWithJcmd(proc.pid, proc.executablePath, { platform, execImpl });

  if (heap && Number.isFinite(heap.usedBytes)) {
    const maxBytes = cmdXmxBytes || heap.maxBytes || configuredMaxBytes;
    const committedBytes = Number.isFinite(heap.committedBytes) ? heap.committedBytes : heap.usedBytes;
    return {
      available: true,
      online: true,
      pid: proc.pid,
      usedBytes: heap.usedBytes,
      committedBytes,
      maxBytes,
      percent: computeUtilizationPercent(heap.usedBytes, maxBytes),
      source: 'jvm-heap',
      gcType: heap.gcType || null,
      timestamp: Date.now(),
    };
  }

  // Fallback to OS process working set (RSS) when jcmd is unavailable (e.g. JRE-only)
  const maxBytes = cmdXmxBytes || configuredMaxBytes;
  const usedBytes = Number.isFinite(proc.workingSetBytes) ? proc.workingSetBytes : null;
  const committedBytes = Number.isFinite(proc.privateBytes) && proc.privateBytes > 0
    ? proc.privateBytes
    : usedBytes;

  return {
    available: usedBytes !== null,
    online: true,
    pid: proc.pid,
    usedBytes,
    committedBytes,
    maxBytes,
    percent: computeUtilizationPercent(usedBytes, maxBytes),
    source: usedBytes !== null ? 'process-rss' : 'unavailable',
    gcType: null,
    timestamp: Date.now(),
  };
}

/**
 * Create a cached/deduplicated sampler so multiple tabs polling /api/mc/metrics
 * share one measurement within `cacheTtlMs`.
 */
function createMemorySampler(getOptions, { cacheTtlMs = 1500 } = {}) {
  let cachedValue = null;
  let cachedKey = '';
  let cachedAt = 0;
  let inFlight = null;

  return async function sample({ force = false } = {}) {
    const opts = typeof getOptions === 'function' ? getOptions() : (getOptions || {});
    const cacheKey = `${opts.online}|${opts.pid || ''}|${opts.fallbackMaxRam || ''}`;
    const now = Date.now();
    if (!force && cachedValue && cachedKey === cacheKey && now - cachedAt < cacheTtlMs) {
      return cachedValue;
    }
    if (inFlight) {
      return inFlight;
    }

    inFlight = sampleMinecraftMemory(opts)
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
  parseSizeToBytes,
  extractXmxFromCommandLine,
  parseJcmdHeapInfo,
  findMinecraftJavaProcess,
  probeJavaHeapWithJcmd,
  computeUtilizationPercent,
  sampleMinecraftMemory,
  createMemorySampler,
};
