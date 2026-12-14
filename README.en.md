# antigravity-mcp

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20.0.0-brightgreen.svg)](https://nodejs.org/)
[![MCP](https://img.shields.io/badge/MCP-Stdio-purple.svg)](https://modelcontextprotocol.io/)

**[简体中文](./README.md)** | **[Architecture](./docs/ARCHITECTURE.md)**

A lightweight **MCP server** that offloads deep thinking, architecture planning, and code generation to **Gemini (Task Mode)** and optional **AI Studio / API pools**, returning ready-to-write code and build commands for **Antigravity, Cursor, Windsurf, or Claude** to execute locally.

## Features

- **External Thinking, Local Execution**: Uses Gemini Web **Task Mode (`Gemini 4 Neon / High`)** by default to produce full code and verification commands; your local coding agent writes files and runs tests.
- **Threshold Buffer & Lossless Handoff**: Tracks per-pool quota in a local ledger (`remaining >= 10` threshold). When a pool runs low or hits rate limits, compresses progress into a `HandoffPacket` and relays to the next enabled pool, falling back cleanly to the local agent when exhausted.
- **Pull Manual Gemini Chats (`pool_pull_latest`)**: Chat directly in Gemini Web/Desktop App, then tell your local agent to pull and execute the latest response with zero extra quota burn.
- **Zero API Keys Required**: Reuses your local Chrome / Edge via `playwright-core` with persistent Google login, cross-process file locking, anti-self-poisoning rate-limit detection, and `data/.gitignore` cookie protection.

---

## Quick Start

Requires **Node.js >= 20** and **Chrome / Edge**.

### Windows (1-Click)
1. Clone or download this repo and double-click **`一键安装配置.bat`**.
2. Sign into your Google account in the browser window, close it (`X`), and restart Antigravity.

### CLI (Windows / macOS / Linux)
```bash
git clone https://github.com/xyz0218xy-ops/antigravity-mcp.git
cd antigravity-mcp
npm install && npm run quickstart
```
Other clients: `npm run quickstart -- --client cursor` (`windsurf` / `claude` / `print`).

### Client Config (`mcp_config.json`)
```json
{
  "mcpServers": {
    "gemini-pool": {
      "command": "node",
      "args": ["/path/to/antigravity-mcp/dist/index.js"]
    }
  }
}
```

---

## Tools

| Tool | Description |
| :--- | :--- |
| `pool_think` | Dispatch a thinking/coding task with multi-turn `session_id` memory and auto-handoff |
| `pool_pull_latest` | Pull the latest response from Gemini / AI Studio Web history (zero extra quota) |
| `pool_quota_status` | Inspect remaining quota, cooldowns, threshold, and active transport |
| `pool_quota_calibrate` | Calibrate `remaining`, `daily_limit`, `threshold`, `reset_usage`, or `clear_cooldown` |
| `pool_handoff_inspect` | Inspect turn history and `HandoffPacket` for a `session_id` |
| `pool_browser_login` | Open the persistent browser profile window for Google sign-in |
| `pool_detect_env` | Detect browser, Gemini Desktop App, Node.js, and enabled pools |

---

## Configuration & CLI

Copy or let first-run generate `config.json` from [`config.example.json`](./config.example.json) (gitignored).
- **Defaults**: Only `gemini` Web Task Mode is enabled by default; `aistudio`, `aistudio_api` (free tier), and `bonus_api` (GCP trial / OpenAI-compatible) are opt-in (`enabled: false`).
- **CLI**: `npm run doctor` | `npm run status` | `npm run login`

## License

[MIT](./LICENSE)
