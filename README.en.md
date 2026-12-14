# gemini-pool-mcp

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20.0.0-brightgreen.svg)](https://nodejs.org/)
[![MCP Compatible](https://img.shields.io/badge/MCP-Stdio-purple.svg)](https://modelcontextprotocol.io/)

**[简体中文文档 (README.md)](./README.md)** | **[Architecture Guide (docs/ARCHITECTURE.md)](./docs/ARCHITECTURE.md)**

`gemini-pool-mcp` is a cross-platform **Model Context Protocol (MCP) thinking router** that chains three independent Gemini quota pools into a seamless **"External Deep-Thinking + Local Agent Execution"** pipeline:

1. **Pool 1: Google AI Studio Web** (`aistudio.google.com` — independent quota pool, zero API key required)
2. **Pool 2: Gemini Desktop App / Gemini Web** (`gemini.google.com` — shared consumer/app quota pool)
3. **Pool 3: Local Coding Agent Fallback** (Antigravity / Cursor / Windsurf / Claude Code — executes file edits, shell commands, and tests locally, and takes over thinking automatically if both external pools run dry)

---

## Key Highlights

- **Threshold `>= 10` Buffer & Lossless Handoff**:
  - Checks a persistent local quota ledger before dispatching (`remaining >= 10` by default).
  - If an active pool drops below `10` mid-reasoning or hits a live rate-limit banner, `gemini-pool-mcp` compresses progress into a structured `HandoffPacket` (decisions made, open questions, next step) and **relays bidirectionally** (`AI Studio ⇄ Gemini`).
  - If all external pools are exhausted or cooling down, it returns `status: "fallback_to_antigravity"` with the accumulated `HandoffPacket` so your local coding agent finishes seamlessly without losing context.
- **Zero API Keys, Cross-Platform (Windows / macOS / Linux)**:
  - Uses `playwright-core` against your existing Chrome, Edge, Brave, or Chromium installation (no 200 MB browser download).
  - Auto-detects the **Gemini Desktop App** (if installed and launched with CDP) without ever killing your running app window, falling back transparently to a persistent Gemini Web tab.
- **Production-Hardened**:
  - **Multi-Window Safe**: Cross-process file locking (with dead-PID stale lock recovery), shared persistent browser CDP attach across multiple IDE windows, and `mtime`-aware quota ledger reloading.
  - **Anti-Self-Poisoning Quota Classifier**: Scans only genuine UI alert/toast banners outside chat turns and code blocks — prompts or code snippets discussing `429`, `rate limit`, or `quota exceeded` will never trigger false-positive cooldowns.
  - **Defense-in-Depth Cookie Protection**: Automatically generates `data/.gitignore` (`*`) at runtime so browser login profiles can never be staged by `git add`.

---

## Zero-Brain 1-Click Quickstart

### Prerequisites
- **Node.js** `>= 20.0.0` and **Google Chrome / Microsoft Edge / Brave / Chromium**

### Option A: Double-Click (Windows Beginners — Zero Terminal Commands)
1. Download / clone this repo and double-click **`一键安装配置.bat`**.
2. It automatically installs dependencies, builds, registers the MCP + global rule (with automatic `.bak` backups), and pops open a browser window.
3. Sign into your Google account in that window, **close the browser window (`X`)**, and **restart Antigravity** — done!

### Option B: Single Command (Windows / macOS / Linux)
```bash
git clone https://github.com/xyz0218xy-ops/antigravity-mcp.git
cd antigravity-mcp
npm install && npm run quickstart
```
*(Or run `bash quickstart.sh` on macOS/Linux. For other IDEs: `npm run quickstart -- --client cursor|windsurf|claude`.)*

---

## Optional Opt-In: Free API Pool & Bonus/Trial Credit API Pool (Disabled by Default)

By default, **both API pools are strictly `enabled: false`** — web-only users run purely `aistudio (Web) -> gemini (Desktop/Web) -> antigravity` with **zero API keys and zero billing risk** (ambient environment variables are never auto-consumed unless explicitly opted in).

Users who also have **AI Studio Free Tier API Keys** or **Google Cloud \$300 Trial / OpenAI-Compatible Bonus Credits** can opt in via `config.json`:

| Pool ID | Default | Quota Source | Highlights |
| :--- | :--- | :--- | :--- |
| `aistudio_api` | **`false` (Off)** | AI Studio Free-Tier API Keys | Multi-key round-robin rotation; auto-skips `429` keys |
| `bonus_api` | **`false` (Off)** | GCP \$300 Trial / OpenAI-compatible bonus APIs | Supports `"protocol": "gemini"` or `"openai"`, plus `totalQuotaLimit` lifetime hard-cap guard |
| `aistudio` | **`false` (Opt-in)** | AI Studio Web (`aistudio.google.com`) | Zero API key, persistent browser login |
| `gemini` | **`true` (Default)** | Gemini Desktop App / Gemini Web | Defaults to **Task Mode + Gemini 4 Neon (High)**; auto-detects Desktop App CDP with seamless web fallback |
| `antigravity` | **Always Fallback** | Local Coding Agent | Takes over with `HandoffPacket` when all enabled external pools are exhausted |

---

## Exposed MCP Tools

| Tool | Description |
| :--- | :--- |
| `pool_think` | Primary thinking router (`task`, `context?`, `session_id?`, `preferred_pool?`, `force_handoff?`) |
| `pool_pull_latest` | Pull the latest response from Gemini Web/App history (zero extra quota) for local execution |
| `pool_quota_status` | View estimated remaining quota, cooldowns, threshold, and active Gemini transport |
| `pool_quota_calibrate` | Calibrate `remaining`, `daily_limit`, `threshold`, `reset_usage`, or `clear_cooldown` |
| `pool_handoff_inspect` | Inspect full multi-turn history and `HandoffPacket` for a `session_id`, or list recent sessions |
| `pool_browser_login` | Open the persistent browser profile window directly from chat for manual login |
| `pool_detect_env` | Detect OS, Node version, browser executable, Gemini Desktop App, and CDP reachability |

---

## License

Released under the [MIT License](./LICENSE).
