(function (global) {
  'use strict';

  const MAX_LOG_LINES = 2000;
  const MAX_CMD_HISTORY = 50;
  const SCROLL_PIN_THRESHOLD_PX = 36;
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

    return { apiBase, wsUrl, isLocal: local };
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
    // Trim a single trailing empty element produced by a trailing newline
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
      this.wsConnected = false;
      this.autoScroll = true;
      this.lineCount = 0;
      this.destroyed = false;

      this.ws = null;
      this.reconnectTimer = null;
      this.reconnectAttempt = 0;
      this.feedbackTimer = null;

      this.cmdHistory = [];
      this.cmdHistoryIndex = -1;

      // DOM elements
      this.elBadge = rootEl.querySelector('[data-mc-badge]');
      this.elBadgeText = rootEl.querySelector('[data-mc-badge-text]');
      this.elWsDot = rootEl.querySelector('[data-mc-ws-dot]');
      this.elWsLabel = rootEl.querySelector('[data-mc-ws-label]');
      this.elStartBtn = rootEl.querySelector('[data-mc-start]');
      this.elStopBtn = rootEl.querySelector('[data-mc-stop]');
      this.elClearBtn = rootEl.querySelector('[data-mc-clear]');
      this.elFeedback = rootEl.querySelector('[data-mc-feedback]');
      this.elViewport = rootEl.querySelector('[data-mc-console]');
      this.elEmpty = rootEl.querySelector('[data-mc-empty]');
      this.elLineCount = rootEl.querySelector('[data-mc-line-count]');
      this.elJumpBtn = rootEl.querySelector('[data-mc-jump]');
      this.elForm = rootEl.querySelector('[data-mc-form]');
      this.elInputWrap = rootEl.querySelector('[data-mc-input-wrap]');
      this.elInput = rootEl.querySelector('[data-mc-input]');
      this.elSendBtn = rootEl.querySelector('[data-mc-send]');

      this.bindEvents();
      this.renderState();
      this.connectWebSocket();
    }

    bindEvents() {
      this._onStartClick = () => this.sendLifecycleAction('start');
      this._onStopClick = () => this.sendLifecycleAction('stop');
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
      if (this.elClearBtn) this.elClearBtn.addEventListener('click', this._onClearClick);
      if (this.elJumpBtn) this.elJumpBtn.addEventListener('click', this._onJumpClick);
      if (this.elViewport) {
        this.elViewport.addEventListener('scroll', this._onViewportScroll, { passive: true });
      }
      if (this.elForm) this.elForm.addEventListener('submit', this._onFormSubmit);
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

    setOnline(online) {
      this.isOnline = Boolean(online);
      this.renderState();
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
    }

    connectWebSocket() {
      if (this.destroyed) return;
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }

      this.setWsStatus('reconnecting', `Connecting to bridge...`);

      let socket;
      try {
        socket = new WebSocket(this.config.wsUrl);
      } catch (err) {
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
        // Fallback: treat non-JSON message as raw stdout line
        this.appendLines(normalizeLogItem(String(rawData), 'stdout'));
        return;
      }

      if (!payload || typeof payload !== 'object') {
        return;
      }

      const type = typeof payload.type === 'string' ? payload.type.toLowerCase() : '';

      // Always check if payload carries an authoritative status update
      if (type === 'status' || type === 'init' || type === 'state') {
        const parsedStatus = extractStatusFromPayload(payload);
        if (parsedStatus !== null) {
          this.setOnline(parsedStatus);
        }
      }

      if (type === 'history' || type === 'init') {
        const rawHistory =
          payload.lines ?? payload.history ?? payload.logs ?? payload.data;
        if (rawHistory !== undefined) {
          this.loadHistory(rawHistory);
        }
        // Also apply status if bundled inside a history payload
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

      // Generic fallback if JSON payload has a line/message without a known type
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

      // Trim oldest DOM nodes when exceeding MAX_LOG_LINES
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

        // Save in local Up/Down history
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
      if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
      if (this.feedbackTimer) clearTimeout(this.feedbackTimer);
      if (this.ws) {
        try {
          this.ws.close(1000, 'Card unmounted');
        } catch (_err) {}
      }
      if (this.elStartBtn) this.elStartBtn.removeEventListener('click', this._onStartClick);
      if (this.elStopBtn) this.elStopBtn.removeEventListener('click', this._onStopClick);
      if (this.elClearBtn) this.elClearBtn.removeEventListener('click', this._onClearClick);
      if (this.elJumpBtn) this.elJumpBtn.removeEventListener('click', this._onJumpClick);
      if (this.elViewport) this.elViewport.removeEventListener('scroll', this._onViewportScroll);
      if (this.elForm) this.elForm.removeEventListener('submit', this._onFormSubmit);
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

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => initMcServerCards());
    } else {
      initMcServerCards();
    }
  }
})(typeof window !== 'undefined' ? window : globalThis);
