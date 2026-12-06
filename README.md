# RG Family Hub — Minecraft Server Dashboard & Hub Card

Dedicated **Minecraft Server** dashboard card and standalone web UI for the **RG Family Hub**, designed to connect to your local Node.js Minecraft Server Bridge (`mc-bridge.js`) running on port `3005`.

Matches the RG Family Hub dark theme (`#12141a` background, `#1c202a` card surface, `#2e3546` borders, `#38bdf8` accent, `#34d399` online green, `#f87171` offline red).

## Features

- **Live Status Badge & Conditional Controls**
  - WebSocket-driven `ONLINE` (green) / `OFFLINE` (red) badge with live bridge connection status and automatic reconnect.
  - **Start Server** (`POST /api/mc/start`) and **Graceful Stop** (`POST /api/mc/stop`) buttons enabled/disabled automatically based on current server state.
- **Live Streaming Console (Terminal View)**
  - Fixed-height (`340px`) dark monospace terminal container.
  - Renders initial backlog lines (`history` payload) and streams live `stdout` / `stderr` lines (`log` payload) with auto-scroll and smart scroll pinning (`Jump to latest ↓` when scrolled up).
  - **Clear Console** button empties the view locally.
- **Remote Command Input**
  - Submit commands with **Enter** or **Send** (`POST /api/mc/command` with `{ "command": "..." }`).
  - Supports **Up / Down** arrow keys for local command history.
- **Automatic Local vs. Remote (`rgfamily.app`) Endpoint Detection**
  - On `localhost` / `127.0.0.1` / `file://`: connects directly to `http://localhost:3005` and `ws://localhost:3005`.
  - On remote HTTPS hosts (e.g., `https://rgfamily.app`): automatically switches to same-origin relative paths (`/api/mc/*`) and `wss://<host>/ws/mc` so browsers avoid mixed-content and CORS errors.
  - Optional overrides via `data-api-base`, `data-ws-url`, `data-ws-path`, or `window.MC_BRIDGE_CONFIG`.

---

## Option 1: Run Standalone Dashboard

```bash
npm install
npm start
```

- Opens on `http://localhost:3006` by default (override via `PORT` in `.env`).
- Includes a built-in HTTP (`/api/mc/*`) and WebSocket (`/ws/mc` & `/`) reverse proxy to `BRIDGE_URL` (default `http://localhost:3005`).
- Windows shortcut: double-click `start.bat` (compatible with `website_launch.bat`).

### Testing Without a Live Minecraft Server

Run the included mock bridge in one terminal and the dashboard in another:

```bash
npm run mock-bridge   # Starts simulated mc-bridge on port 3005
npm start             # Starts dashboard on port 3006
```

Run automated integration tests:

```bash
npm test
```

---

## Option 2: Drop Into Your `rgfamily` Hub Dashboard

1. Copy the scoped card assets into your hub's static directory:
   - `public/css/mc-card.css` -> `<hub>/public/css/mc-card.css`
   - `public/js/mc-card.js` -> `<hub>/public/js/mc-card.js`
2. Add the stylesheet in your hub dashboard's `<head>`:
   ```html
   <link rel="stylesheet" href="/css/mc-card.css" />
   ```
3. Paste the `<section class="mc-card" data-mc-card>...</section>` markup from [`hub-integration/mc-card-snippet.html`](hub-integration/mc-card-snippet.html) into your hub dashboard alongside Idler1, Scrapple, and Calendar.
4. Load the controller before `</body>`:
   ```html
   <script src="/js/mc-card.js"></script>
   ```
5. **For remote access over `https://rgfamily.app`**: attach [`hub-integration/hub-proxy-snippet.js`](hub-integration/hub-proxy-snippet.js) to your hub's Express `server.js` so `/api/mc/*` and `/ws/mc` proxy to `http://localhost:3005`.

---

## Expected `mc-bridge.js` Protocol

- **HTTP Endpoints**:
  - `POST /api/mc/start`
  - `POST /api/mc/stop`
  - `POST /api/mc/command` with JSON body `{ "command": "..." }`
- **WebSocket JSON Payloads** (flexible key parsing):
  - Status: `{ "type": "status", "status": "online" | "offline" }` (also accepts `online: true|false` or `running: true|false`)
  - History: `{ "type": "history", "lines": ["..."] }` (also accepts `data`, `logs`, or `history` arrays/strings)
  - Live log: `{ "type": "log", "line": "...", "stream": "stdout" | "stderr" }` (also accepts `data`, `message`, or `text`)
