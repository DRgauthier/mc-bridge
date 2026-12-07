(function (global) {
  'use strict';

  const MAX_LOG_LINES = 2000;
  const MAX_CMD_HISTORY = 50;
  const SCROLL_PIN_THRESHOLD_PX = 36;
  const MASKED_ADDRESS_TEXT = '••••••••••••••••';
  const DEFAULT_SERVER_ADDRESS = 'mc.rgfamily.app';
  const DEFAULT_RAM = '6G';
  const METRICS_POLL_INTERVAL_MS = 3000;
  const WS_METRICS_FRESH_MS = 5000;
  const BYTES_PER_MB = 1024 * 1024;
  const BYTES_PER_GB = 1024 * 1024 * 1024;
  const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', '']);

  function isLocalEnvironment() {
    if (typeof window === 'undefined' || !window.location) {
      return true;
    }
    const { protocol, hostname } = window.location;
    if (protocol === 'file:') {
      return true;
    }
    return LOCAL_HOSTS.has(hostname);
  }

  function resolveBridgeConfig(rootEl, options = {}) {
    const globalCfg = (typeof window !== 'undefined' && window.MC_BRIDGE_CONFIG) || {};
    const dataset = (rootEl && rootEl.dataset) || {};

    const explicitApiBase = options.apiBase ?? dataset.apiBase ?? globalCfg.apiBase;
    const explicitWsUrl = options.wsUrl ?? dataset.wsUrl ?? globalCfg.wsUrl;
    const wsPath = options.wsPath ?? dataset.wsPath ?? globalCfg.wsPath ?? '/ws/mc';
    const serverAddress =
      options.serverAddress ??
      dataset.serverAddress ??
      globalCfg.serverAddress ??
      DEFAULT_SERVER_ADDRESS;

    const local = isLocalEnvironment();

    let apiBase;
    if (explicitApiBase !== undefined && explicitApiBase !== '') {
      apiBase = String(explicitApiBase).replace(/\/+$/, '');
    } else if (local) {
      apiBase = 'http://localhost:3005';
    } else {
      // Remote access (e.g. https://rgfamily.app): use same-origin relative proxied paths
      apiBase = '';
    }

    let wsUrl;
    if (explicitWsUrl !== undefined && explicitWsUrl !== '') {
      wsUrl = String(explicitWsUrl);
    } else if (local) {
      wsUrl = 'ws://localhost:3005';
    } else {
      const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const normalizedPath = wsPath.startsWith('/') ? wsPath : `/${wsPath}`;
      wsUrl = `${wsProto}//${window.location.host}${normalizedPath}`;
    }

    return { apiBase, wsUrl, serverAddress, isLocal: local };
  }

  function normalizeOnlineFlag(value) {
    if (typeof value === 'boolean') return value;
    if (typeof value === 'string') {
      const lower = value.trim().toLowerCase();
      if (lower === 'online' || lower === 'running' || lower === 'started' || lower === 'up' || lower === 'true') {
        return true;
      }
      if (lower === 'offline' || lower === 'stopped' || lower === 'down' || lower === 'false') {
        return false;
      }
    }
    return null;
  }

  function extractStatusFromPayload(payload) {
    if (!payload || typeof payload !== 'object') return null;
    for (const key of ['online', 'running', 'status', 'state', 'data']) {
      if (key in payload) {
        const parsed = normalizeOnlineFlag(payload[key]);
        if (parsed !== null) return parsed;
      }
    }
    return null;
  }

  function normalizeRamOption(value) {
    if (typeof value !== 'string') return null;
    const match = value.trim().toUpperCase().match(/^(\d+)\s*G(?:B)?$/);
    return match ? `${match[1]}G` : null;
  }

  function ramOptionToBytes(ramOption) {
    const normalized = normalizeRamOption(ramOption);
    if (!normalized) return null;
    const gb = Number(normalized.slice(0, -1));
    return Number.isFinite(gb) && gb > 0 ? gb * BYTES_PER_GB : null;
  }

  function formatMemoryBytes(bytes, { preferGb = false } = {}) {
    if (!Number.isFinite(bytes) || bytes < 0) return '—';
    if (bytes === 0) return '0.00 GB';
    if (!preferGb && bytes < BYTES_PER_GB) {
      return `${Math.max(1, Math.round(bytes / BYTES_PER_MB))} MB`;
    }
    return `${(bytes / BYTES_PER_GB).toFixed(2)} GB`;
  }

  function formatMemorySourceLabel(source, gcType) {
    if (source === 'jvm-heap') {
      return gcType ? `JVM Heap • ${gcType}` : 'JVM Heap';
    }
    if (source === 'process-rss') {
      return 'Process RAM';
    }
    return '';
  }

  function getUtilizationTone(percent) {
    if (!Number.isFinite(percent)) return '';
    if (percent >= 90) return 'danger';
    if (percent >= 70) return 'warn';
    return 'normal';
  }

  function normalizeLogItem(item, defaultStream = 'stdout') {
    if (item === null || item === undefined) return [];
    if (typeof item === 'string') {
      return splitLines(item).map((text) => ({ text, stream: defaultStream }));
    }
    if (typeof item === 'object') {
      const rawText =
        item.line ?? item.message ?? item.text ?? item.data ?? item.msg ?? '';
      const stream =
        item.stream === 'stderr' || item.level === 'error' || item.isError
          ? 'stderr'
          : item.stream || defaultStream;
      return splitLines(String(rawText)).map((text) => ({ text, stream }));
    }
    return [{ text: String(item), stream: defaultStream }];
  }

  function splitLines(raw) {
    if (!raw) return [];
    const normalized = String(raw).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const parts = normalized.split('\n');
    if (parts.length > 1 && parts[parts.length - 1] === '') {
      parts.pop();
    }
    return parts;
  }

  function classifyLogTone(text, stream) {
    if (stream === 'system') return 'mc-log--system';
    if (stream === 'cmd') return 'mc-log--cmd';
    if (stream === 'stderr') return 'mc-log--stderr';
    if (/\b(ERROR|FATAL|SEVERE|Exception)\b/i.test(text)) return 'mc-log--error';
    if (/\b(WARN|WARNING)\b/i.test(text)) return 'mc-log--warn';
    return '';
  }

  async function copyTextToClipboard(text) {
    if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return;
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
  }

  class McServerCard {
    constructor(rootEl, options = {}) {
      if (!rootEl) {
        throw new Error('McServerCard requires a valid root DOM element.');
      }

      this.root = rootEl;
      this.config = resolveBridgeConfig(rootEl, options);

      // State
      this.isOnline = false;
      this.isBusy = false;
      this.isSendingCommand = false;
      this.isUpdatingRam = false;
      this.isUpdatingWhitelist = false;
      this.currentRam = DEFAULT_RAM;
      this.memoryMetrics = null;
      this.lastWsMetricsAt = 0;
      this.metricsFetching = false;
      this.metricsUseSameOriginFallback = false;
      this.isAddressVisible = false;
      this.whitelist = [];
      this.wsConnected = false;
      this.autoScroll = true;
      this.lineCount = 0;
      this.destroyed = false;

      this.ws = null;
      this.reconnectTimer = null;
      this.reconnectAttempt = 0;
      this.metricsPollTimer = null;
      this.feedbackTimer = null;
      this.whitelistFeedbackTimer = null;
      this.copyResetTimer = null;

      this.cmdHistory = [];
      this.cmdHistoryIndex = -1;

      // DOM elements — header & controls
      this.elBadge = rootEl.querySelector('[data-mc-badge]');
      this.elBadgeText = rootEl.querySelector('[data-mc-badge-text]');
      this.elWsDot = rootEl.querySelector('[data-mc-ws-dot]');
      this.elWsLabel = rootEl.querySelector('[data-mc-ws-label]');
      this.elStartBtn = rootEl.querySelector('[data-mc-start]');
      this.elStopBtn = rootEl.querySelector('[data-mc-stop]');
      this.elRamWrap = rootEl.querySelector('[data-mc-ram-wrap]');
      this.elRamSelect = rootEl.querySelector('[data-mc-ram]');
      this.elClearBtn = rootEl.querySelector('[data-mc-clear]');
      this.elFeedback = rootEl.querySelector('[data-mc-feedback]');

      // DOM elements — RAM utilization meter
      this.elRamMeter = rootEl.querySelector('[data-mc-ram-meter]');
      this.elRamSource = rootEl.querySelector('[data-mc-ram-source]');
      this.elRamValues = rootEl.querySelector('[data-mc-ram-values]');
      this.elRamPct = rootEl.querySelector('[data-mc-ram-pct]');
      this.elRamTrack = rootEl.querySelector('[data-mc-ram-track]');
      this.elRamCommitted = rootEl.querySelector('[data-mc-ram-committed]');
      this.elRamFill = rootEl.querySelector('[data-mc-ram-fill]');

      // DOM elements — connection info bar
      this.elAddressValue = rootEl.querySelector('[data-mc-address-value]');
      this.elAddressToggle = rootEl.querySelector('[data-mc-address-toggle]');
      this.elAddressEyeOpen = rootEl.querySelector('[data-mc-eye-open]');
      this.elAddressEyeClosed = rootEl.querySelector('[data-mc-eye-closed]');
      this.elAddressCopy = rootEl.querySelector('[data-mc-address-copy]');
      this.elAddressCopyLabel = rootEl.querySelector('[data-mc-address-copy-label]');

      // DOM elements — console & command input
      this.elViewport = rootEl.querySelector('[data-mc-console]');
      this.elEmpty = rootEl.querySelector('[data-mc-empty]');
      this.elLineCount = rootEl.querySelector('[data-mc-line-count]');
      this.elJumpBtn = rootEl.querySelector('[data-mc-jump]');
      this.elForm = rootEl.querySelector('[data-mc-form]');
      this.elInputWrap = rootEl.querySelector('[data-mc-input-wrap]');
      this.elInput = rootEl.querySelector('[data-mc-input]');
      this.elSendBtn = rootEl.querySelector('[data-mc-send]');

      // DOM elements — whitelist manager
      this.elWhitelistCount = rootEl.querySelector('[data-mc-whitelist-count]');
      this.elWhitelistChips = rootEl.querySelector('[data-mc-whitelist-chips]');
      this.elWhitelistForm = rootEl.querySelector('[data-mc-whitelist-form]');
      this.elWhitelistInput = rootEl.querySelector('[data-mc-whitelist-input]');
      this.elWhitelistAddBtn = rootEl.querySelector('[data-mc-whitelist-add]');
      this.elWhitelistFeedback = rootEl.querySelector('[data-mc-whitelist-feedback]');

      this.bindEvents();
      this.renderAddress();
      this.renderWhitelist();
      this.renderState();
      this.connectWebSocket();
      this.loadRam();
      this.loadWhitelist();
    }

    bindEvents() {
      this._onStartClick = () => this.sendLifecycleAction('start');
      this._onStopClick = () => this.sendLifecycleAction('stop');
      this._onRamChange = () => {
        if (!this.elRamSelect) return;
        this.updateRam(this.elRamSelect.value);
      };
      this._onAddressToggle = () => {
        this.isAddressVisible = !this.isAddressVisible;
        this.renderAddress();
      };
      this._onAddressCopy = () => this.copyServerAddress();
      this._onClearClick = () => this.clearConsole();
      this._onJumpClick = () => {
        this.autoScroll = true;
        this.scrollToBottom();
        this.updateJumpButton();
      };
      this._onViewportScroll = () => {
        if (!this.elViewport) return;
        const distanceFromBottom =
          this.elViewport.scrollHeight -
          this.elViewport.scrollTop -
          this.elViewport.clientHeight;
        this.autoScroll = distanceFromBottom <= SCROLL_PIN_THRESHOLD_PX;
        this.updateJumpButton();
      };
      this._onFormSubmit = (event) => {
        event.preventDefault();
        this.sendCommand();
      };
      this._onWhitelistSubmit = (event) => {
        event.preventDefault();
        this.addWhitelistPlayer();
      };
      this._onInputKeyDown = (event) => {
        if (event.key === 'ArrowUp') {
          if (this.cmdHistory.length === 0) return;
          event.preventDefault();
          if (this.cmdHistoryIndex < this.cmdHistory.length - 1) {
            this.cmdHistoryIndex += 1;
          }
          this.elInput.value =
            this.cmdHistory[this.cmdHistory.length - 1 - this.cmdHistoryIndex] || '';
        } else if (event.key === 'ArrowDown') {
          if (this.cmdHistoryIndex <= 0) {
            this.cmdHistoryIndex = -1;
            this.elInput.value = '';
            return;
          }
          event.preventDefault();
          this.cmdHistoryIndex -= 1;
          this.elInput.value =
            this.cmdHistory[this.cmdHistory.length - 1 - this.cmdHistoryIndex] || '';
        }
      };

      if (this.elStartBtn) this.elStartBtn.addEventListener('click', this._onStartClick);
      if (this.elStopBtn) this.elStopBtn.addEventListener('click', this._onStopClick);
      if (this.elRamSelect) this.elRamSelect.addEventListener('change', this._onRamChange);
      if (this.elAddressToggle) this.elAddressToggle.addEventListener('click', this._onAddressToggle);
      if (this.elAddressCopy) this.elAddressCopy.addEventListener('click', this._onAddressCopy);
      if (this.elClearBtn) this.elClearBtn.addEventListener('click', this._onClearClick);
      if (this.elJumpBtn) this.elJumpBtn.addEventListener('click', this._onJumpClick);
      if (this.elViewport) {
        this.elViewport.addEventListener('scroll', this._onViewportScroll, { passive: true });
      }
      if (this.elForm) this.elForm.addEventListener('submit', this._onFormSubmit);
      if (this.elWhitelistForm) {
        this.elWhitelistForm.addEventListener('submit', this._onWhitelistSubmit);
      }
      if (this.elInput) this.elInput.addEventListener('keydown', this._onInputKeyDown);
    }

    setWsStatus(state, label) {
      if (this.elWsDot) this.elWsDot.dataset.state = state;
      if (this.elWsLabel) this.elWsLabel.textContent = label;
    }

    setFeedback(message, tone = 'info', autoClearMs = 5000) {
      if (!this.elFeedback) return;
      if (this.feedbackTimer) {
        clearTimeout(this.feedbackTimer);
        this.feedbackTimer = null;
      }
      this.elFeedback.textContent = message || '';
      this.elFeedback.dataset.tone = tone;
      if (message && autoClearMs > 0) {
        this.feedbackTimer = setTimeout(() => {
          if (this.elFeedback) {
            this.elFeedback.textContent = '';
            this.elFeedback.dataset.tone = '';
          }
        }, autoClearMs);
      }
    }

    setWhitelistFeedback(message, tone = 'info', autoClearMs = 5000) {
      if (!this.elWhitelistFeedback) return;
      if (this.whitelistFeedbackTimer) {
        clearTimeout(this.whitelistFeedbackTimer);
        this.whitelistFeedbackTimer = null;
      }
      this.elWhitelistFeedback.textContent = message || '';
      this.elWhitelistFeedback.dataset.tone = tone;
      if (message && autoClearMs > 0) {
        this.whitelistFeedbackTimer = setTimeout(() => {
          if (this.elWhitelistFeedback) {
            this.elWhitelistFeedback.textContent = '';
            this.elWhitelistFeedback.dataset.tone = '';
          }
        }, autoClearMs);
      }
    }

    setOnline(online) {
      const nextOnline = Boolean(online);
      const changed = this.isOnline !== nextOnline;
      this.isOnline = nextOnline;

      if (!nextOnline) {
        this.stopMetricsPolling();
        this.memoryMetrics = null;
      } else {
        this.startMetricsPolling();
        if (changed && Date.now() - this.lastWsMetricsAt > WS_METRICS_FRESH_MS) {
          this.loadMetrics();
        }
      }

      this.renderState();
    }

    renderAddress() {
      if (this.elAddressValue) {
        this.elAddressValue.textContent = this.isAddressVisible
          ? this.config.serverAddress
          : MASKED_ADDRESS_TEXT;
        this.elAddressValue.dataset.masked = String(!this.isAddressVisible);
      }
      if (this.elAddressToggle) {
        this.elAddressToggle.setAttribute('aria-pressed', String(this.isAddressVisible));
        this.elAddressToggle.setAttribute(
          'aria-label',
          this.isAddressVisible ? 'Hide server address' : 'Reveal server address'
        );
        this.elAddressToggle.title = this.isAddressVisible
          ? 'Hide server address'
          : 'Reveal server address';
      }
      if (this.elAddressEyeOpen) this.elAddressEyeOpen.hidden = this.isAddressVisible;
      if (this.elAddressEyeClosed) this.elAddressEyeClosed.hidden = !this.isAddressVisible;
    }

    async copyServerAddress() {
      try {
        await copyTextToClipboard(this.config.serverAddress);
        if (this.elAddressCopyLabel) {
          this.elAddressCopyLabel.textContent = 'Copied!';
        }
        if (this.copyResetTimer) clearTimeout(this.copyResetTimer);
        this.copyResetTimer = setTimeout(() => {
          if (this.elAddressCopyLabel) {
            this.elAddressCopyLabel.textContent = 'Copy';
          }
        }, 2000);
      } catch (_err) {
        this.setFeedback('Could not copy server address to clipboard.', 'error', 4000);
      }
    }

    renderState() {
      const statusStr = this.isOnline ? 'online' : 'offline';

      if (this.elBadge) {
        this.elBadge.dataset.status = statusStr;
        this.elBadge.setAttribute('aria-label', `Server status: ${statusStr.toUpperCase()}`);
      }
      if (this.elBadgeText) {
        this.elBadgeText.textContent = this.isOnline ? 'ONLINE' : 'OFFLINE';
      }

      if (this.elStartBtn) {
        this.elStartBtn.disabled = this.isOnline || this.isBusy;
      }
      if (this.elStopBtn) {
        this.elStopBtn.disabled = !this.isOnline || this.isBusy;
      }

      const ramDisabled = this.isOnline || this.isBusy || this.isUpdatingRam;
      if (this.elRamSelect) {
        this.elRamSelect.disabled = ramDisabled;
        if (this.elRamSelect.value !== this.currentRam) {
          const matchingOption = Array.from(this.elRamSelect.options).find(
            (opt) => opt.value === this.currentRam
          );
          if (matchingOption) {
            this.elRamSelect.value = this.currentRam;
          }
        }
      }
      if (this.elRamWrap) {
        this.elRamWrap.dataset.disabled = String(ramDisabled);
      }

      const cmdDisabled = !this.isOnline || this.isSendingCommand;
      if (this.elInput) {
        this.elInput.disabled = cmdDisabled;
        this.elInput.placeholder = this.isOnline
          ? 'Enter server command (e.g. list, say Hello, time set day)...'
          : 'Server must be online to send commands...';
      }
      if (this.elInputWrap) {
        this.elInputWrap.dataset.disabled = String(cmdDisabled);
      }
      if (this.elSendBtn) {
        this.elSendBtn.disabled = cmdDisabled;
      }

      if (this.elWhitelistInput) {
        this.elWhitelistInput.disabled = this.isUpdatingWhitelist;
      }
      if (this.elWhitelistAddBtn) {
        this.elWhitelistAddBtn.disabled = this.isUpdatingWhitelist;
      }

      this.renderMemoryMetrics();
    }

    applyMemoryMetrics(memory) {
      if (!memory || typeof memory !== 'object') return;
      this.memoryMetrics = memory;
      this.renderMemoryMetrics();
    }

    renderMemoryMetrics() {
      if (!this.elRamMeter) return;

      const metrics = this.memoryMetrics;
      const configuredMaxBytes = ramOptionToBytes(this.currentRam) || 6 * BYTES_PER_GB;
      const maxBytes =
        this.isOnline && metrics && Number.isFinite(metrics.maxBytes) && metrics.maxBytes > 0
          ? metrics.maxBytes
          : configuredMaxBytes;
      const maxLabel = formatMemoryBytes(maxBytes, { preferGb: true });

      if (!this.isOnline) {
        this.elRamMeter.dataset.state = 'offline';
        delete this.elRamMeter.dataset.tone;
        this.elRamMeter.title = `Server offline — ${maxLabel} pool assigned to Minecraft`;
        if (this.elRamValues) this.elRamValues.textContent = `0.00 GB / ${maxLabel}`;
        if (this.elRamPct) this.elRamPct.textContent = 'Offline';
        if (this.elRamSource) {
          this.elRamSource.textContent = '';
          this.elRamSource.hidden = true;
        }
        if (this.elRamCommitted) this.elRamCommitted.style.width = '0%';
        if (this.elRamFill) this.elRamFill.style.width = '0%';
        if (this.elRamTrack) {
          this.elRamTrack.setAttribute('aria-valuenow', '0');
          this.elRamTrack.setAttribute('aria-valuetext', `Offline — ${maxLabel} assigned`);
        }
        return;
      }

      const hasLiveUsage =
        metrics &&
        metrics.available !== false &&
        Number.isFinite(metrics.usedBytes) &&
        metrics.usedBytes >= 0 &&
        maxBytes > 0;

      if (!hasLiveUsage) {
        const isUnavailable = Boolean(metrics && metrics.available === false);
        this.elRamMeter.dataset.state = isUnavailable ? 'unavailable' : 'pending';
        delete this.elRamMeter.dataset.tone;
        this.elRamMeter.title = isUnavailable
          ? `Unable to inspect Minecraft Java process RAM (${maxLabel} pool)`
          : `Sampling Minecraft RAM usage (${maxLabel} pool)...`;
        if (this.elRamValues) this.elRamValues.textContent = `— / ${maxLabel}`;
        if (this.elRamPct) this.elRamPct.textContent = isUnavailable ? 'N/A' : 'Sampling...';
        if (this.elRamSource) {
          this.elRamSource.textContent = '';
          this.elRamSource.hidden = true;
        }
        if (this.elRamCommitted) this.elRamCommitted.style.width = '0%';
        if (this.elRamFill) this.elRamFill.style.width = '0%';
        if (this.elRamTrack) {
          this.elRamTrack.setAttribute('aria-valuenow', '0');
          this.elRamTrack.setAttribute(
            'aria-valuetext',
            isUnavailable ? `RAM telemetry unavailable (${maxLabel} pool)` : `Sampling RAM usage (${maxLabel} pool)`
          );
        }
        return;
      }

      const usedBytes = Math.max(0, metrics.usedBytes);
      const computedPct = Number.isFinite(metrics.percent)
        ? metrics.percent
        : (usedBytes / maxBytes) * 100;
      const pct = Math.min(100, Math.max(0, computedPct));
      const committedBytes =
        Number.isFinite(metrics.committedBytes) && metrics.committedBytes > usedBytes
          ? Math.min(maxBytes, metrics.committedBytes)
          : 0;
      const committedPct = committedBytes > 0 ? Math.min(100, (committedBytes / maxBytes) * 100) : 0;

      const usedLabel = formatMemoryBytes(usedBytes);
      const sourceLabel = formatMemorySourceLabel(metrics.source, metrics.gcType);
      const tone = getUtilizationTone(pct);
      const roundedPct = Math.round(pct);

      this.elRamMeter.dataset.state = 'online';
      this.elRamMeter.dataset.tone = tone;

      const tooltipParts = [`Minecraft RAM: ${usedLabel} / ${maxLabel} (${pct.toFixed(1)}%)`];
      if (committedBytes > 0) {
        tooltipParts.push(`Committed: ${formatMemoryBytes(committedBytes)}`);
      }
      if (sourceLabel) {
        tooltipParts.push(sourceLabel);
      }
      this.elRamMeter.title = tooltipParts.join(' • ');

      if (this.elRamValues) this.elRamValues.textContent = `${usedLabel} / ${maxLabel}`;
      if (this.elRamPct) this.elRamPct.textContent = `${roundedPct}%`;
      if (this.elRamSource) {
        this.elRamSource.textContent = sourceLabel;
        this.elRamSource.hidden = !sourceLabel;
      }
      if (this.elRamCommitted) {
        this.elRamCommitted.style.width = `${committedPct.toFixed(1)}%`;
      }
      if (this.elRamFill) {
        this.elRamFill.style.width = `${pct.toFixed(1)}%`;
      }
      if (this.elRamTrack) {
        this.elRamTrack.setAttribute('aria-valuenow', String(roundedPct));
        this.elRamTrack.setAttribute(
          'aria-valuetext',
          `${usedLabel} used of ${maxLabel} assigned (${pct.toFixed(1)}%)`
        );
      }
    }

    startMetricsPolling() {
      if (this.destroyed || !this.elRamMeter || this.metricsPollTimer) return;
      this.metricsPollTimer = setInterval(() => {
        if (this.destroyed || !this.isOnline) {
          this.stopMetricsPolling();
          return;
        }
        if (typeof document !== 'undefined' && document.hidden) return;
        if (Date.now() - this.lastWsMetricsAt < WS_METRICS_FRESH_MS) return;
        this.loadMetrics();
      }, METRICS_POLL_INTERVAL_MS);
    }

    stopMetricsPolling() {
      if (this.metricsPollTimer) {
        clearInterval(this.metricsPollTimer);
        this.metricsPollTimer = null;
      }
    }

    async loadMetrics() {
      if (!this.elRamMeter || this.destroyed || this.metricsFetching) return;
      this.metricsFetching = true;

      try {
        const base = this.metricsUseSameOriginFallback ? '' : this.config.apiBase;
        let res = await fetch(`${base}/api/mc/metrics`, { method: 'GET' });

        if (
          res.status === 404 &&
          !this.metricsUseSameOriginFallback &&
          this.config.apiBase &&
          typeof window !== 'undefined' &&
          window.location &&
          window.location.origin !== this.config.apiBase
        ) {
          const fallbackRes = await fetch('/api/mc/metrics', { method: 'GET' });
          if (fallbackRes.ok) {
            this.metricsUseSameOriginFallback = true;
            res = fallbackRes;
          }
        }

        if (!res.ok) return;
        const body = await this.parseResponseBody(res);
        if (body && typeof body === 'object') {
          if (body.ram) {
            const normalized = normalizeRamOption(body.ram);
            if (normalized && normalized !== this.currentRam) {
              this.currentRam = normalized;
            }
          }
          const mem = body.memory || (Number.isFinite(body.usedBytes) ? body : null);
          if (mem) {
            this.applyMemoryMetrics(mem);
          }
        }
      } catch (_err) {
        // Ignore transient network errors; next poll or WS frame will retry
      } finally {
        this.metricsFetching = false;
      }
    }

    connectWebSocket() {
      if (this.destroyed) return;
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }

      this.setWsStatus('reconnecting', 'Connecting to bridge...');

      let socket;
      try {
        socket = new WebSocket(this.config.wsUrl);
      } catch (_err) {
        this.setWsStatus('disconnected', 'Bridge connection error');
        this.scheduleReconnect();
        return;
      }

      this.ws = socket;

      socket.addEventListener('open', () => {
        if (this.destroyed || this.ws !== socket) return;
        this.wsConnected = true;
        this.reconnectAttempt = 0;
        const targetLabel = this.config.isLocal ? 'localhost:3005' : window.location.host;
        this.setWsStatus('connected', `Live stream • ${targetLabel}`);
        this.loadRam();
        this.loadWhitelist();
        if (this.isOnline) {
          this.loadMetrics();
        }
      });

      socket.addEventListener('message', (event) => {
        if (this.destroyed || this.ws !== socket) return;
        this.handleWsMessage(event.data);
      });

      socket.addEventListener('close', () => {
        if (this.destroyed || this.ws !== socket) return;
        this.wsConnected = false;
        this.setWsStatus('reconnecting', 'Bridge disconnected • Reconnecting...');
        this.scheduleReconnect();
      });

      socket.addEventListener('error', () => {
        if (this.destroyed || this.ws !== socket) return;
        this.wsConnected = false;
        this.setWsStatus('disconnected', 'Bridge unreachable');
      });
    }

    scheduleReconnect() {
      if (this.destroyed || this.reconnectTimer) return;
      const delayMs = Math.min(1000 * Math.pow(2, this.reconnectAttempt), 10000);
      this.reconnectAttempt += 1;
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        this.connectWebSocket();
      }, delayMs);
    }

    handleWsMessage(rawData) {
      let payload;
      try {
        payload = JSON.parse(rawData);
      } catch (_err) {
        this.appendLines(normalizeLogItem(String(rawData), 'stdout'));
        return;
      }

      if (!payload || typeof payload !== 'object') {
        return;
      }

      const type = typeof payload.type === 'string' ? payload.type.toLowerCase() : '';

      if (type === 'metrics' || type === 'ram_usage') {
        this.lastWsMetricsAt = Date.now();
        const mem = payload.memory || payload;
        this.applyMemoryMetrics(mem);
        return;
      }

      if (type === 'status' || type === 'init' || type === 'state') {
        const parsedStatus = extractStatusFromPayload(payload);
        if (parsedStatus !== null) {
          this.setOnline(parsedStatus);
        }
        if (payload.memory && typeof payload.memory === 'object') {
          this.lastWsMetricsAt = Date.now();
          this.applyMemoryMetrics(payload.memory);
        }
      }

      if (type === 'ram' && payload.ram) {
        const normalized = normalizeRamOption(payload.ram);
        if (normalized) {
          this.currentRam = normalized;
          this.renderState();
        }
        return;
      }

      if (type === 'history' || type === 'init') {
        const rawHistory =
          payload.lines ?? payload.history ?? payload.logs ?? payload.data;
        if (rawHistory !== undefined) {
          this.loadHistory(rawHistory);
        }
        if (type === 'history') {
          const parsedStatus = extractStatusFromPayload(payload);
          if (parsedStatus !== null) {
            this.setOnline(parsedStatus);
          }
        }
        return;
      }

      if (type === 'log' || type === 'stdout' || type === 'stderr') {
        const defaultStream = type === 'stderr' ? 'stderr' : (payload.stream || 'stdout');
        const entries = normalizeLogItem(payload, defaultStream);
        this.appendLines(entries);
        return;
      }

      if ('line' in payload || 'message' in payload || 'data' in payload) {
        if (type !== 'status') {
          this.appendLines(normalizeLogItem(payload, payload.stream || 'stdout'));
        }
      }
    }

    loadHistory(rawHistory) {
      this.clearConsole({ keepEmptyHidden: true });

      const entries = [];
      if (Array.isArray(rawHistory)) {
        for (const item of rawHistory) {
          entries.push(...normalizeLogItem(item, 'stdout'));
        }
      } else if (typeof rawHistory === 'string') {
        entries.push(...normalizeLogItem(rawHistory, 'stdout'));
      }

      if (entries.length === 0) {
        this.updateEmptyState();
        return;
      }

      const trimmed = entries.slice(-MAX_LOG_LINES);
      this.autoScroll = true;
      this.appendLines(trimmed, { forceScroll: true });
    }

    appendLines(entries, { forceScroll = false } = {}) {
      if (!this.elViewport || !entries || entries.length === 0) return;

      const fragment = document.createDocumentFragment();
      for (const entry of entries) {
        const lineEl = document.createElement('div');
        const toneClass = classifyLogTone(entry.text, entry.stream);
        lineEl.className = toneClass ? `mc-log ${toneClass}` : 'mc-log';
        lineEl.textContent = entry.text;
        fragment.appendChild(lineEl);
        this.lineCount += 1;
      }

      if (this.elEmpty) {
        this.elEmpty.hidden = true;
      }

      this.elViewport.appendChild(fragment);

      while (this.lineCount > MAX_LOG_LINES) {
        const firstLog = this.elViewport.querySelector('.mc-log');
        if (!firstLog) break;
        firstLog.remove();
        this.lineCount -= 1;
      }

      this.updateLineCounter();

      if (forceScroll || this.autoScroll) {
        this.scrollToBottom();
      }
      this.updateJumpButton();
    }

    clearConsole({ keepEmptyHidden = false } = {}) {
      if (!this.elViewport) return;
      const logs = this.elViewport.querySelectorAll('.mc-log');
      for (const node of logs) {
        node.remove();
      }
      this.lineCount = 0;
      this.autoScroll = true;
      this.updateLineCounter();
      if (!keepEmptyHidden) {
        this.updateEmptyState();
      }
      this.updateJumpButton();
    }

    updateEmptyState() {
      if (this.elEmpty) {
        this.elEmpty.hidden = this.lineCount > 0;
      }
    }

    updateLineCounter() {
      if (this.elLineCount) {
        this.elLineCount.textContent = `${this.lineCount} ${this.lineCount === 1 ? 'line' : 'lines'}`;
      }
    }

    scrollToBottom() {
      if (!this.elViewport) return;
      this.elViewport.scrollTop = this.elViewport.scrollHeight;
    }

    updateJumpButton() {
      if (!this.elJumpBtn) return;
      this.elJumpBtn.hidden = this.autoScroll || this.lineCount === 0;
    }

    async parseResponseBody(res) {
      const text = await res.text();
      if (!text) return {};
      try {
        return JSON.parse(text);
      } catch (_err) {
        return { message: text };
      }
    }

    async loadRam() {
      if (!this.elRamSelect) return;
      try {
        const res = await fetch(`${this.config.apiBase}/api/mc/ram`, { method: 'GET' });
        if (!res.ok) return;
        const body = await this.parseResponseBody(res);
        const normalized = normalizeRamOption(body.ram);
        if (normalized) {
          this.currentRam = normalized;
          this.renderState();
        }
      } catch (_err) {
        // Keep default 6G until bridge is reachable
      }
    }

    async updateRam(nextRam) {
      if (this.isOnline || this.isUpdatingRam) {
        this.renderState();
        return;
      }

      const previousRam = this.currentRam;
      this.isUpdatingRam = true;
      this.renderState();
      this.setFeedback(`Updating RAM allocation to ${nextRam}...`, 'info', 0);

      try {
        const res = await fetch(`${this.config.apiBase}/api/mc/ram`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ram: nextRam }),
        });
        const body = await this.parseResponseBody(res);

        if (!res.ok) {
          throw new Error(body.error || body.message || `HTTP ${res.status}`);
        }

        const confirmed = normalizeRamOption(body.ram) || nextRam;
        this.currentRam = confirmed;
        this.setFeedback(body.message || `RAM allocation updated to ${confirmed}.`, 'success', 4000);
      } catch (err) {
        this.currentRam = previousRam;
        this.setFeedback(`Failed to update RAM: ${err.message}`, 'error', 6000);
      } finally {
        this.isUpdatingRam = false;
        this.renderState();
      }
    }

    async loadWhitelist() {
      if (!this.elWhitelistChips) return;
      try {
        const res = await fetch(`${this.config.apiBase}/api/mc/whitelist`, { method: 'GET' });
        if (!res.ok) return;
        const body = await this.parseResponseBody(res);
        const players = Array.isArray(body) ? body : (Array.isArray(body.whitelist) ? body.whitelist : []);
        this.whitelist = players;
        this.renderWhitelist();
      } catch (_err) {
        // Bridge unreachable; retry on WS open
      }
    }

    renderWhitelist() {
      if (this.elWhitelistCount) {
        const n = this.whitelist.length;
        this.elWhitelistCount.textContent = `${n} ${n === 1 ? 'player' : 'players'}`;
      }
      if (!this.elWhitelistChips) return;

      this.elWhitelistChips.textContent = '';

      if (this.whitelist.length === 0) {
        const empty = document.createElement('span');
        empty.className = 'mc-whitelist__empty';
        empty.textContent = 'No whitelisted players yet.';
        this.elWhitelistChips.appendChild(empty);
        return;
      }

      const fragment = document.createDocumentFragment();
      for (const entry of this.whitelist) {
        const name = typeof entry === 'string' ? entry : (entry && entry.name) || '';
        const uuid = typeof entry === 'object' && entry && entry.uuid ? entry.uuid : '';
        if (!name) continue;

        const chip = document.createElement('span');
        chip.className = 'mc-whitelist__chip';
        if (uuid) {
          chip.title = `UUID: ${uuid}`;
        }

        const label = document.createElement('span');
        label.textContent = name;
        chip.appendChild(label);

        const removeBtn = document.createElement('button');
        removeBtn.type = 'button';
        removeBtn.className = 'mc-whitelist__chip-remove';
        removeBtn.textContent = '×';
        removeBtn.disabled = this.isUpdatingWhitelist;
        removeBtn.setAttribute('aria-label', `Remove ${name} from whitelist`);
        removeBtn.title = `Remove ${name}`;
        removeBtn.addEventListener('click', () => this.removeWhitelistPlayer(name));
        chip.appendChild(removeBtn);

        fragment.appendChild(chip);
      }

      this.elWhitelistChips.appendChild(fragment);
    }

    async addWhitelistPlayer() {
      if (!this.elWhitelistInput || this.isUpdatingWhitelist) return;
      const username = this.elWhitelistInput.value.trim();
      if (!username) return;

      this.isUpdatingWhitelist = true;
      this.renderState();
      this.renderWhitelist();
      this.setWhitelistFeedback(`Looking up "${username}" on Mojang...`, 'info', 0);

      try {
        const res = await fetch(`${this.config.apiBase}/api/mc/whitelist`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username }),
        });
        const body = await this.parseResponseBody(res);

        if (!res.ok) {
          throw new Error(body.error || body.message || `HTTP ${res.status}`);
        }

        if (Array.isArray(body.whitelist)) {
          this.whitelist = body.whitelist;
        } else if (body.player) {
          this.whitelist = [...this.whitelist, body.player];
        } else {
          await this.loadWhitelist();
        }

        this.elWhitelistInput.value = '';
        this.setWhitelistFeedback(
          body.message || `Added ${body.player?.name || username} to whitelist.`,
          'success',
          4500
        );
      } catch (err) {
        this.setWhitelistFeedback(err.message, 'error', 6500);
      } finally {
        this.isUpdatingWhitelist = false;
        this.renderState();
        this.renderWhitelist();
        if (this.elWhitelistInput) this.elWhitelistInput.focus();
      }
    }

    async removeWhitelistPlayer(name) {
      if (!name || this.isUpdatingWhitelist) return;

      this.isUpdatingWhitelist = true;
      this.renderState();
      this.renderWhitelist();
      this.setWhitelistFeedback(`Removing ${name}...`, 'info', 0);

      try {
        const res = await fetch(
          `${this.config.apiBase}/api/mc/whitelist/${encodeURIComponent(name)}`,
          { method: 'DELETE' }
        );
        const body = await this.parseResponseBody(res);

        if (!res.ok) {
          throw new Error(body.error || body.message || `HTTP ${res.status}`);
        }

        if (Array.isArray(body.whitelist)) {
          this.whitelist = body.whitelist;
        } else {
          this.whitelist = this.whitelist.filter(
            (entry) => (entry?.name || '').toLowerCase() !== name.toLowerCase()
          );
        }

        this.setWhitelistFeedback(body.message || `Removed ${name} from whitelist.`, 'success', 4000);
      } catch (err) {
        this.setWhitelistFeedback(`Failed to remove ${name}: ${err.message}`, 'error', 6000);
      } finally {
        this.isUpdatingWhitelist = false;
        this.renderState();
        this.renderWhitelist();
      }
    }

    async sendLifecycleAction(action) {
      if (this.isBusy) return;
      const endpoint = `${this.config.apiBase}/api/mc/${action}`;
      const label = action === 'start' ? 'Starting Minecraft server...' : 'Sending graceful stop...';

      this.isBusy = true;
      this.renderState();
      this.setFeedback(label, 'info', 0);

      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
        });
        const body = await this.parseResponseBody(res);

        if (!res.ok) {
          throw new Error(body.error || body.message || `HTTP ${res.status}`);
        }

        const updatedStatus = extractStatusFromPayload(body);
        if (updatedStatus !== null) {
          this.setOnline(updatedStatus);
        }

        const successMsg =
          body.message ||
          (action === 'start' ? 'Start request sent.' : 'Graceful stop request sent.');
        this.setFeedback(successMsg, 'success', 4000);
      } catch (err) {
        this.setFeedback(`Failed to ${action} server: ${err.message}`, 'error', 7000);
      } finally {
        this.isBusy = false;
        this.renderState();
      }
    }

    async sendCommand() {
      if (!this.elInput || !this.isOnline || this.isSendingCommand) return;
      const command = this.elInput.value.trim();
      if (!command) return;

      const endpoint = `${this.config.apiBase}/api/mc/command`;
      this.isSendingCommand = true;
      this.renderState();

      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ command }),
        });
        const body = await this.parseResponseBody(res);

        if (!res.ok) {
          throw new Error(body.error || body.message || `HTTP ${res.status}`);
        }

        if (this.cmdHistory[this.cmdHistory.length - 1] !== command) {
          this.cmdHistory.push(command);
          if (this.cmdHistory.length > MAX_CMD_HISTORY) {
            this.cmdHistory.shift();
          }
        }
        this.cmdHistoryIndex = -1;
        this.elInput.value = '';
        this.setFeedback(`Command sent: ${command}`, 'info', 3000);
      } catch (err) {
        this.setFeedback(`Command failed: ${err.message}`, 'error', 6000);
      } finally {
        this.isSendingCommand = false;
        this.renderState();
        if (this.elInput && !this.elInput.disabled) {
          this.elInput.focus();
        }
      }
    }

    destroy() {
      this.destroyed = true;
      this.stopMetricsPolling();
      if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
      if (this.feedbackTimer) clearTimeout(this.feedbackTimer);
      if (this.whitelistFeedbackTimer) clearTimeout(this.whitelistFeedbackTimer);
      if (this.copyResetTimer) clearTimeout(this.copyResetTimer);
      if (this.ws) {
        try {
          this.ws.close(1000, 'Card unmounted');
        } catch (_err) {}
      }
      if (this.elStartBtn) this.elStartBtn.removeEventListener('click', this._onStartClick);
      if (this.elStopBtn) this.elStopBtn.removeEventListener('click', this._onStopClick);
      if (this.elRamSelect) this.elRamSelect.removeEventListener('change', this._onRamChange);
      if (this.elAddressToggle) this.elAddressToggle.removeEventListener('click', this._onAddressToggle);
      if (this.elAddressCopy) this.elAddressCopy.removeEventListener('click', this._onAddressCopy);
      if (this.elClearBtn) this.elClearBtn.removeEventListener('click', this._onClearClick);
      if (this.elJumpBtn) this.elJumpBtn.removeEventListener('click', this._onJumpClick);
      if (this.elViewport) this.elViewport.removeEventListener('scroll', this._onViewportScroll);
      if (this.elForm) this.elForm.removeEventListener('submit', this._onFormSubmit);
      if (this.elWhitelistForm) this.elWhitelistForm.removeEventListener('submit', this._onWhitelistSubmit);
      if (this.elInput) this.elInput.removeEventListener('keydown', this._onInputKeyDown);
    }
  }

  function initMcServerCards(scope = document) {
    const instances = [];
    const cards = scope.querySelectorAll('[data-mc-card]');
    for (const cardEl of cards) {
      if (cardEl._mcServerCardInstance) {
        instances.push(cardEl._mcServerCardInstance);
        continue;
      }
      const instance = new McServerCard(cardEl);
      cardEl._mcServerCardInstance = instance;
      instances.push(instance);
    }
    return instances;
  }

  global.McServerCard = McServerCard;
  global.initMcServerCards = initMcServerCards;
  global.resolveMcBridgeConfig = resolveBridgeConfig;
  global.formatMcMemoryBytes = formatMemoryBytes;

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => initMcServerCards());
    } else {
      initMcServerCards();
    }
  }
})(typeof window !== 'undefined' ? window : globalThis);
