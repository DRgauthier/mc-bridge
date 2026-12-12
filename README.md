# RG Family Hub — Minecraft Server Dashboard & Hub Card

Dedicated **Vanilla Minecraft Server • Java 26.2** dashboard card and standalone web UI for the **RG Family Hub**, designed to connect to your local Node.js Minecraft Server Bridge (`mc-bridge.js`) running on port `3005`.

Matches the RG Family Hub dark theme (`#12141a` background, `#1c202a` card surface, `#2e3546` borders, `#38bdf8` accent, `#34d399` online green, `#f87171` offline red).

## Features

- **Server Version Header & Live Status Badge**
  - Displays `Vanilla Minecraft Server • Java 26.2` alongside a WebSocket-driven `ONLINE` (green) / `OFFLINE` (red) status badge and automatic reconnect.
  - **Start Server** (`POST /api/mc/start`) and **Graceful Stop** (`POST /api/mc/stop`) buttons enable/disable automatically based on current server state.
- **Dynamic RAM Allocation Selector**
  - Dropdown next to **Start Server**: `4 GB`, `6 GB (Default)`, `8 GB`, `10 GB`, `12 GB`.
  - Loads current allocation via `GET /api/mc/ram` from `run.bat` and updates `-Xms`/`-Xmx` via `POST /api/mc/ram` (disabled while server is `ONLINE`, and rejected with HTTP `400` server-side if online).
- **Live Minecraft RAM Utilization Meter**
  - Displays real-time RAM usage specifically out of the pool assigned to Minecraft (`-Xmx`), e.g. `2.45 GB / 6.00 GB (41%)`, with a color-coded progress bar (healthy, warning at 70%+, critical at 90%+) and a subtle committed-heap indicator.
  - Inspects the Minecraft `java` process directly via `jcmd <pid> GC.heap_info` (with automatic OS process RSS fallback if `jcmd` is unavailable), works across Windows (`run.bat` -> `cmd.exe` -> `java.exe`) and Linux/macOS, and automatically falls back to local process inspection in `server.js` if `mc-bridge.js` does not yet expose `/api/mc/metrics`.
- **Active Players Panel**
  - Displays who is actively connected to the server in real time with online player pills, active count / max slots badge (e.g. `2 / 20 online`), and an on-demand **Refresh** button.
  - Combines live WebSocket updates (`players` payload + console `joined the game` / `left the game` / `list` parsing) with Minecraft Server List Ping (SLP) TCP queries via `GET /api/mc/players`, so it works both with updated bridges and out-of-the-box with unmodified `mc-bridge.js` instances.
- **Connection Info Bar with Hidden Eye Toggle**
  - Displays a masked **Server Address** (`••••••••••••••••`) by default with an **Eye** reveal/hide toggle and a one-click **Copy** button.
  - Automatically queries the server computer (`GET /api/mc/info`) to detect its LAN IPv4 address and Minecraft port (from `server.properties` or `25565`) so no personal IP needs to be committed to GitHub. Optionally override locally via `MC_SERVER_ADDRESS` in `.env`, `data-server-address="..."`, or `window.MC_BRIDGE_CONFIG.serverAddress`.
- **Live Streaming Console (Terminal View)**
  - Fixed-height (`340px`) dark monospace terminal container.
  - Loads initial backlog (`history` payload), appends live `stdout`/`stderr` (`log` payload) with auto-scroll and smart scroll pinning (`Jump to latest ↓`), and includes **Clear Console**.
- **Remote Command Input**
  - Submit commands with **Enter** or **Send** (`POST /api/mc/command` with `{ "command": "..." }`), with **Up / Down** arrow history.
- **Collapsible Whitelist Manager (Mojang UUID Lookup)**
  - Lists players from `whitelist.json` (`GET /api/mc/whitelist`) as removable chips.
  - Adds players (`POST /api/mc/whitelist` with `{ "username": "..." }`) by querying `https://api.mojang.com/users/profiles/minecraft/<username>`, formatting the UUID as `8-4-4-4-12`, saving `{ uuid, name }` to `whitelist.json`, and piping `whitelist reload` via stdin when online.
  - Removes players (`DELETE /api/mc/whitelist/:name`) and triggers `whitelist reload` if online.
- **Automatic Local vs. Remote (`rgfamily.app`) Endpoint Detection**
  - On `localhost` / `127.0.0.1` / `file://`: connects directly to `http://localhost:3005` and `ws://localhost:3005`.
  - On remote HTTPS hosts (e.g., `https://rgfamily.app`): automatically switches to same-origin `/api/mc/*` and `wss://<host>/ws/mc`.

---

## Option 1: Run Standalone Dashboard

```bash
npm install
npm start
```

- Opens on `http://localhost:3006` by default (override via `PORT` in `.env`).
- Proxies `/api/mc/*` and `/ws/mc` to `BRIDGE_URL` (default `http://localhost:3005`).
- Optionally set `MC_SERVER_DIR` in `.env` if you want `server.js` itself to read/write `run.bat` and `whitelist.json` directly instead of proxying `/api/mc/ram` and `/api/mc/whitelist` to `mc-bridge.js`.
- Windows shortcut: double-click `start.bat` (compatible with `website_launch.bat`).

### Testing Without a Live Minecraft Server

```bash
npm run mock-bridge   # Starts simulated mc-bridge on port 3005
npm start             # Starts dashboard on port 3006
```

Run automated integration tests:

```bash
npm test
```

---

## Option 2: Drop Into Your `rgfamily` Hub & `mc-bridge.js`

1. Copy the scoped card assets into your hub's static directory:
   - `public/css/mc-card.css` -> `<hub>/public/css/mc-card.css`
   - `public/js/mc-card.js` -> `<hub>/public/js/mc-card.js`
2. Include the stylesheet in your hub's `<head>`:
   ```html
   <link rel="stylesheet" href="/css/mc-card.css" />
   ```
3. Paste `<section class="mc-card" ...>` from [`hub-integration/mc-card-snippet.html`](hub-integration/mc-card-snippet.html) into your hub dashboard (the server IP & port are auto-detected via `GET /api/mc/info`, or can be overridden locally via `MC_SERVER_ADDRESS` in `.env`).
4. Load the controller before `</body>`:
   ```html
   <script src="/js/mc-card.js"></script>
   ```
5. **For remote access over `https://rgfamily.app`**: attach [`hub-integration/hub-proxy-snippet.js`](hub-integration/hub-proxy-snippet.js) to your hub's Express `server.js`.
6. **To add `/api/mc/info`, `/api/mc/metrics`, `/api/mc/players`, `/api/mc/ram`, and `/api/mc/whitelist` to your local `mc-bridge.js`**: attach [`hub-integration/mc-bridge-routes-snippet.js`](hub-integration/mc-bridge-routes-snippet.js) (alongside `lib/mc-server-files.js`, `lib/mc-metrics.js`, `lib/mc-players.js`, and `lib/mc-network.js`).

---

## Bridge API Protocol

- **Lifecycle & Console**:
  - `POST /api/mc/start`
  - `POST /api/mc/stop`
  - `POST /api/mc/command` (`{ "command": "..." }`)
- **Server Connection Info (Auto-Detected LAN IP & Port)**:
  - `GET /api/mc/info` -> `{ "ok": true, "serverAddress": "<lan-ip>:25565", "host": "<lan-ip>", "port": 25565, "source": "auto-lan" | "server.properties" | "env" }`
- **Live RAM Utilization Metrics**:
  - `GET /api/mc/metrics` -> `{ "ok": true, "online": true, "ram": "6G", "memory": { "available": true, "usedBytes": ..., "committedBytes": ..., "maxBytes": ..., "percent": 41.2, "source": "jvm-heap", "gcType": "G1GC" } }`
- **Active Players**:
  - `GET /api/mc/players` -> `{ "ok": true, "online": true, "players": [{ "name": "Steve", "uuid": "..." }], "onlineCount": 1, "maxPlayers": 20, "source": "slp" | "console" }`
- **Dynamic RAM (`run.bat`)**:
  - `GET /api/mc/ram` -> `{ "ok": true, "ram": "6G", "options": ["4G", "6G", "8G", "10G", "12G"] }`
  - `POST /api/mc/ram` (`{ "ram": "8G" }`) -> updates `-Xms` and `-Xmx` in `run.bat` (returns `400` if online)
- **Whitelist (`whitelist.json` + Mojang API)**:
  - `GET /api/mc/whitelist` -> `{ "ok": true, "whitelist": [{ "uuid": "...", "name": "..." }] }`
  - `POST /api/mc/whitelist` (`{ "username": "..." }`) -> looks up Mojang UUID, formats `8-4-4-4-12`, saves to `whitelist.json`, runs `whitelist reload` if online
  - `DELETE /api/mc/whitelist/:name` -> removes entry from `whitelist.json`, runs `whitelist reload` if online
- **WebSocket Payloads**:
  - `{ "type": "status", "status": "online" | "offline" }`
  - `{ "type": "metrics", "memory": { "usedBytes": ..., "committedBytes": ..., "maxBytes": ..., "percent": ... } }`
  - `{ "type": "players", "online": true, "players": [{ "name": "Steve" }], "onlineCount": 1, "maxPlayers": 20 }`
  - `{ "type": "history", "lines": ["..."] }`
  - `{ "type": "log", "line": "...", "stream": "stdout" | "stderr" }`
